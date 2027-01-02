import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { NimbaError } from '../errors.js'
import { enforce } from '../policy.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { packagePath, readManifest } from './files.js'
import { aliases } from './impact.js'
import { parse, supported } from './parse.js'
import type { Entry } from './query.js'

export type ChangeSelection = {
  base: string
  components: string[]
  selectedNames: string[]
  removed: string[]
  unsupported: string[]
  warnings: string[]
}

const execute = promisify(execFile)
const history = () => new NimbaError('METADATA_HISTORY',
  'Check that the project is in a Git worktree and the base commit is available locally. Fetch missing history before comparing changes.')
const scope = () => new NimbaError('METADATA_CHANGE_SCOPE', 'Compare a smaller set of changes or choose a more recent base commit.')

function reader(cwd: string, signal?: AbortSignal) {
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1',
  }
  return async (...args: string[]) => {
    throwIfCancelled(signal)
    try {
      const { stdout } = await execute('git', ['--no-pager', '--literal-pathspecs',
        '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, signal, env, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' })
      return new TextDecoder('utf-8', { fatal: true }).decode(stdout)
    } catch {
      throwIfCancelled(signal)
      throw history()
    }
  }
}

type Git = ReturnType<typeof reader>
async function commit(directory: string, git: Git, base: string) {
  if (!/^[\w][\w./~-]*(?:\^\d*)*$/.test(base) || base.length > 200 || base.includes('..')) throw history()
  const result = await git('rev-parse', '--show-toplevel', '--show-prefix', '--verify', '--end-of-options', base + '^{commit}')
  const [root, prefix, sha, tail, extra] = result.split(/\r?\n/)
  if (!root || prefix === undefined || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || tail !== '' || extra !== undefined ||
    relative(join(root, prefix), await realpath(directory))) throw history()
  // A worktree diff can run clean filters even with external diff and text conversion disabled.
  const keys = await git('config', '--includes', '--null', '--name-only', '--list')
  if (keys.split('\0').some(key => /^filter\..+\.(clean|process)$/i.test(key))) {
    throw new NimbaError('METADATA_FILTER', 'Use a checkout without custom Git clean or process filters for metadata analysis.')
  }
  return sha
}

const settings = ['sfdx-project.json', '.forceignore']

async function checkIndex(git: Git, roots: string[]) {
  const index = await git('ls-files', '-v', '--stage', '-z', '--', '.')
  for (const row of index.split('\0')) {
    if (!row || /^H (?:100644|100755|120000) [0-9a-f]+ 0\t/.test(row)) continue
    if (!row.includes('\t')) throw history()
    const path = row.slice(row.indexOf('\t') + 1)
    // A gitlink can contain a whole package even when no indexed file starts with that package path.
    if (settings.includes(path) || roots.some(root => !root || path === root || path.startsWith(root + '/') || root.startsWith(path + '/'))) {
      throw new NimbaError('METADATA_WORKTREE', 'Use a complete checkout without hidden index changes, merge conflicts or nested submodules in Salesforce package directories.')
    }
  }
  return roots.includes('') ? ['.'] : [...roots, ...settings]
}

/** Resolve one immutable baseline. A missing path is distinct from an unavailable blob. */
export async function sourceBaseline(directory: string, base: string, signal?: AbortSignal) {
  enforce('scripts', directory)
  const git = reader(directory, signal)
  const sha = await commit(directory, git, base)
  const scopePaths = await checkIndex(git, [...(await readManifest(directory)).packages.keys()])
  const tree = await git('ls-tree', '-r', '-z', sha, '--', ...scopePaths)
  const files = new Map<string, string>()
  for (const row of tree.split('\0')) {
    if (!row) continue
    const match = /^(\d+) (?:blob|commit) ([a-f0-9]+)\t(.+)$/s.exec(row)
    if (!match || match[2]!.length !== sha.length) throw history()
    files.set(match[3]!, /^100(644|755)$/.test(match[1]!) ? match[2]! : '')
  }
  let remaining = 96 * 1024 * 1024
  let reads = 0
  return async (path: string, current: string) => {
    throwIfCancelled(signal)
    if (packagePath(path) !== path) throw history()
    const blob = files.get(path)
    if (blob === undefined) return
    if (!blob) throw history()
    // Avoid one Git process per unchanged file. Git hashes the blob header as well as its content.
    const hash = createHash(sha.length === 40 ? 'sha1' : 'sha256')
    if (hash.update('blob ' + Buffer.byteLength(current) + '\0').update(current).digest('hex') === blob) return current
    if (++reads > 500) throw scope()
    const previous = await git('cat-file', 'blob', blob)
    if ((remaining -= Buffer.byteLength(previous)) < 0) throw scope()
    return previous
  }
}

async function changedPaths(git: Git, sha: string, roots: string[]) {
  const scopePaths = await checkIndex(git, roots)
  const output = await git('diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--ignore-submodules=all', '--relative', sha, '--', ...scopePaths)
  const parts = output.split('\0')
  const files = new Map<string, string>()
  if (parts.pop() !== '' || parts.length % 2) throw history()
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i]!
    if (!/^[AMDT]$/.test(status)) throw history()
    files.set(parts[i + 1]!, status)
  }
  const others = await git('ls-files', '--others', '--exclude-standard', '-z', '--', ...scopePaths)
  for (const path of others.split('\0')) if (path) files.set(path, files.has(path) ? 'M' : 'A')
  if (files.size > 25000) throw scope()
  return files
}

const forward = (path: string) => path.replaceAll('\\', '/')
const member = ({ type, name }: Entry['item']) => type + ':' + name.toLowerCase()

async function previous(git: Git, sha: string, paths: string[], unsupported: Set<string>) {
  if (paths.length > 100) throw scope()
  const old: Entry[] = []
  let bytes = 0
  for (const path of paths) {
    const content = await git('cat-file', 'blob', sha + ':./' + path)
    if ((bytes += Buffer.byteLength(content)) > 24 * 1024 * 1024) throw scope()
    try {
      const members = parse(path, content)
      if (!members.length) unsupported.add(path)
      for (const { type, name } of members) old.push({ item: { type, name, paths: [path] }, evidence: [] })
    } catch { unsupported.add(path) }
  }
  return old
}

function selection(entries: Entry[], paths: Set<string>, old: Entry[], warnings: string[]) {
  const matches = aliases(old)
  const prior = new Set(old.map(entry => member(entry.item)))
  const counts = new Map<string, number>()
  const names = new Set<string>()
  for (const { item, evidence } of entries) {
    const name = item.name.toLowerCase()
    counts.set(name, (counts.get(name) ?? 0) + 1)
    if (old.length && !item.paths.some(path => paths.has(forward(path))) &&
      (prior.has(member(item)) || evidence.some(fact => matches(fact).length))) {
      paths.add(forward(item.paths[0]!))
    }
  }
  for (const { item } of entries) if (item.paths.some(path => paths.has(forward(path)))) names.add(item.name)
  if ([...names].some(name => counts.get(name.toLowerCase())! > 1)) {
    warnings.push('Several components share an API name. Select the package and type before running impacted tests.')
  }
  return [...names].sort()
}

/** Compare a specific base tree with current source. Treat renames as a removal and an addition. */
export async function changes(directory: string, entries: Entry[], base: string, signal?: AbortSignal): Promise<ChangeSelection> {
  throwIfCancelled(signal)
  enforce('scripts', directory)
  const git = reader(directory, signal)
  const sha = await commit(directory, git, base)
  const roots = [...(await readManifest(directory)).packages.keys()]
  const indexed = new Set(entries.flatMap(entry => entry.item.paths.map(forward)))
  const components = new Set<string>()
  const unsupported = new Set<string>()
  const removed: string[] = []
  const inspect: string[] = []
  const warnings: string[] = []
  for (const [path, status] of await changedPaths(git, sha, roots)) {
    if (settings.includes(path)) unsupported.add(path)
    else if (roots.some(root => !root || path.startsWith(root + '/'))) {
      try {
        if (packagePath(path) !== path) throw history()
      } catch { unsupported.add('[excluded path]'); continue }
      if (!supported(path) || status === 'T') unsupported.add(path)
      else if (status === 'D') {
        removed.push(path)
        inspect.push(path)
      } else {
        if (indexed.has(path)) components.add(path)
        else unsupported.add(path)
        if (status === 'M' && /\.(labels|object)(-meta\.xml)?$/.test(path)) inspect.push(path)
      }
    }
  }
  const current = new Set(entries.flatMap(({ item }) => item.paths.map(path => forward(path) + ':' + member(item))))
  const old = (await previous(git, sha, inspect, unsupported))
    .filter(({ item }) => !current.has(item.paths[0] + ':' + member(item)))
  throwIfCancelled(signal)
  const changed = components.size
  const selectedNames = selection(entries, components, old, warnings)
  if (components.size > changed) warnings.push('Selection includes files that still define or reference removed members.')
  if (unsupported.size) warnings.push('Some changes fall outside the metadata index. Review them before narrowing validation.')
  return { base: sha, components: [...components].sort(), selectedNames, removed: removed.sort(), unsupported: [...unsupported].sort(), warnings }
}
