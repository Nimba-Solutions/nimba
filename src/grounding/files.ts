import { constants, type BigIntStats } from 'node:fs'
import { access, lstat, open, opendir, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import ignore from 'ignore'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { redact, sensitiveSource } from '../services/redact.js'

const manifest = z.object({
  packageDirectories: z.array(z.object({ path: z.string().min(1), package: z.string().trim().min(1).optional() })).min(1).max(256),
})
const megabyte = 1024 * 1024
const scanLimit = () => new NimbaError('METADATA_SCAN_LIMIT', 'The local metadata scan exceeded its limits. Exclude unrelated files with .forceignore.')
const invalidProject = () => new NimbaError('METADATA_PROJECT', 'Check sfdx-project.json and its package directories. Use distinct, project-relative folders without links.')
const unsafe = /[<>:"|?*\\/\p{Cc}\p{Cf}]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu
const excluded = /^\.|^(?:node_modules|namedCredentials|externalCredentials|authproviders|connectedApps|certificates|package2-(?:descriptor|manifest)\.json)$|\.(?:pem|key|crt|pfx|p12|jks|keystore|dup)$/i
const credentialFile = /^(?:secrets?|credentials?|passwords?|sfdxAuthUrl|auth)(?:$|\.(?:json|ya?ml|txt|env|xml)$)/i
const privateXml = /<(?:\w+:)?(?:password|privateKey|consumerSecret|clientSecret|accessToken|refreshToken|apiKey|secret)\b/i

export const safeSource = (content: string) => !privateXml.test(content) && redact(content) === content

export function packagePath(path: string) {
  const parts = path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '').split('/')
  if (path === '.' || path === './' || path === '.\\') return ''
  if (parts.some(part => !part || unsafe.test(part) || excluded.test(part) || credentialFile.test(part) || sensitiveSource(part))) throw invalidProject()
  return parts.join('/')
}

async function checkFolder(root: string, path: string) {
  let folder = root
  for (const part of path ? path.split('/') : []) {
    folder = join(folder, part)
    if (!(await lstat(folder)).isDirectory()) throw invalidProject()
  }
  if (relative(folder, await realpath(folder))) throw invalidProject()
}

type Snapshot = { stat: BigIntStats; content: string }
// Retain only the last successful scan. The caller may mutate the returned maps.
let cache: { root: string; snapshots: Map<string, Snapshot> } | undefined

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
}

async function text(file: string, stat: BigIntStats, limit: number, prior?: Snapshot) {
  if (!stat.isFile() || stat.nlink !== 1n) throw invalidProject()
  if (stat.size > limit) throw scanLimit()
  if (relative(file, await realpath(file))) throw invalidProject()
  if (prior && stat.ino && same(stat, prior.stat)) {
    await access(file, constants.R_OK)
    return prior.content
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!same(stat, await handle.stat({ bigint: true }))) throw invalidProject()
    const bytes = Buffer.alloc(Number(stat.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== bytes.length || !same(stat, await handle.stat({ bigint: true }))) throw invalidProject()
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally { await handle.close() }
}

export async function readManifest(directory: string) {
  if (!(await lstat(resolve(directory))).isDirectory()) throw invalidProject()
  const config = join(await realpath(directory), 'sfdx-project.json')
  const raw: unknown = JSON.parse(await text(config, await lstat(config, { bigint: true }), megabyte))
  const packages = new Map<string, string>()
  for (const entry of manifest.parse(raw).packageDirectories) {
    const path = packagePath(entry.path)
    const name = entry.package ?? (path || '.')
    if (packages.has(path) || sensitiveSource(name) || /[\p{Cc}\p{Cf}]/u.test(name)) throw invalidProject()
    packages.set(path, name)
  }
  return { packages, raw }
}

async function configuration(root: string) {
  const { packages } = await readManifest(root)
  const file = join(root, '.forceignore')
  const info = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const patterns = info ? await text(file, info, 128 * 1024) : ''
  return { packages, rules: ignore.default().add(patterns) }
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = items.values()
  let failed = false
  async function worker() {
    for (const item of queue) {
      if (failed) return
      try { await work(item) } catch (error) { failed = true; throw error }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(items.length, 16) }, worker))
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

type Location = { path: string; name: string }
type RequiredPath = (path: string) => boolean
async function discover(root: string, supported: (path: string) => boolean, signal?: AbortSignal, required?: RequiredPath) {
  const { packages: roots, rules } = await configuration(root).catch(() => { throw invalidProject() })
  const candidates: Location[] = []
  const unsupported = new Map<string, number>()
  let folders: Location[] = []
  for (const [path, name] of roots) {
    signal?.throwIfAborted()
    if (path && rules.ignores(path + '/')) continue
    await checkFolder(root, path)
    folders.push({ path, name })
  }
  let entries = 0
  async function visit({ path: folder, name }: Location) {
    signal?.throwIfAborted()
    const dir = join(root, folder)
    if (relative(dir, await realpath(dir))) throw invalidProject()
    for await (const entry of await opendir(dir, { bufferSize: 128 })) {
      signal?.throwIfAborted()
      if (++entries > 150000) throw scanLimit()
      const path = folder ? folder + '/' + entry.name : entry.name
      if (excluded.test(entry.name) || credentialFile.test(entry.name) || sensitiveSource(entry.name) || entry.isSymbolicLink()) {
        if (required?.(path) && !rules.ignores(path)) throw new NimbaError('METADATA_PARTIAL', 'A required metadata path failed the file safety checks.')
        continue
      }
      if (unsafe.test(entry.name)) throw invalidProject()
      if (rules.ignores(path + (entry.isDirectory() ? '/' : ''))) continue
      if (entry.isDirectory()) {
        if (!roots.has(path)) folders.push({ path, name })
      } else if (entry.isFile() && path !== 'sfdx-project.json') {
        if (!supported(path)) {
          const suffix = /\.([a-z][a-z0-9]{0,48})-meta\.xml$/i.exec(entry.name)?.[1]
          if (suffix) unsupported.set(suffix, 1 + (unsupported.get(suffix) ?? 0))
          continue
        }
        if (candidates.length >= 25000) throw scanLimit()
        candidates.push({ path, name })
      }
    }
  }
  for (let depth = 0; folders.length; depth++) {
    if (depth > 48) throw scanLimit()
    const batch = folders
    folders = []
    await parallel(batch, visit)
  }
  candidates.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { candidates, unsupported: Object.fromEntries([...unsupported].sort()) }
}

async function scan(root: string, supported: (path: string) => boolean, signal?: AbortSignal, required?: RequiredPath) {
  const { candidates, unsupported } = await discover(root, supported, signal, required)
  const prior = cache?.root === root ? cache.snapshots : undefined
  const snapshots = new Map<string, Snapshot>()
  let bytes = 0n
  await parallel(candidates, async ({ path }) => {
    signal?.throwIfAborted()
    const file = join(root, path)
    const stat = await lstat(file, { bigint: true })
    if (stat.nlink !== 1n || !stat.isFile()) return
    if ((bytes += stat.size) > 96 * megabyte) throw scanLimit()
    const content = await text(file, stat, 4 * megabyte, prior?.get(path))
    if (content.includes('\0')) throw new NimbaError('METADATA_SCAN_FAILED', 'Expected UTF-8 text in a metadata source file.')
    if (safeSource(content)) snapshots.set(path, { stat, content })
  })
  signal?.throwIfAborted()
  const files = new Map<string, string>()
  const packages = new Map<string, string>()
  for (const { path, name } of candidates) {
    const snapshot = snapshots.get(path)
    if (!snapshot) continue
    files.set(path, snapshot.content)
    packages.set(path, name)
  }
  cache = { root, snapshots }
  return { files, packages, unsupported, skipped: candidates.length - files.size }
}

/** Read supported local metadata only. A failed or cancelled scan never returns a partial index. */
export async function sourceFiles(directory: string, supported: (path: string) => boolean, signal?: AbortSignal, required?: RequiredPath) {
  signal?.throwIfAborted()
  try {
    if (!(await lstat(resolve(directory))).isDirectory()) throw invalidProject()
    return await scan(await realpath(directory), supported, signal, required)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof NimbaError) throw error
    throw new NimbaError('METADATA_SCAN_FAILED', 'Could not read all local metadata. Check package folders, file permissions and UTF-8 encoding.')
  }
}
