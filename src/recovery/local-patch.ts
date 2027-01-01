import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { NimbaError } from '../errors.js'
import { assertHead, readExcerpts } from './patch.js'

function git(directory: string, args: string[], input?: string): Promise<string> {
  return new Promise((accept, reject) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd: directory, windowsHide: true, maxBuffer: 1024 * 1024,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
      },
    }, (error, stdout) => error ? reject(error) : accept(stdout))
    child.stdin?.on('error', reject).end(input)
  })
}

/** The verifier reads the committed tree. Include ignored metadata in the drift check. */
export async function cleanRevision(directory: string): Promise<string> {
  try {
    const root = await realpath(directory)
    // Windows can spell the same folder with a short name or different casing.
    // Check for redirects directly instead of comparing the spelling.
    for (let path = resolve(directory); path !== dirname(path); path = dirname(path)) {
      if ((await lstat(path)).isSymbolicLink()) throw new Error()
    }
    if (!(await lstat(join(root, '.git'))).isDirectory()) throw new Error()
    const [top, head] = (await git(root, ['rev-parse', '--show-toplevel', 'HEAD'])).trimEnd().split('\n')
    if (!top || await realpath(top) !== root || !head) throw new Error()
    const [changed, extra, flags] = await Promise.all([
      git(root, ['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none']),
      git(root, ['ls-files', '--others', '-z', '--', 'force-app']),
      git(root, ['ls-files', '-v', '-z']),
    ])
    if (changed || extra || flags.split('\0').some(entry => entry && !entry.startsWith('H '))) throw new Error()
    await assertHead(root, head)
    return head
  } catch {
    throw new NimbaError('RECOVERY_CHECKOUT', 'Repair requires a clean Git checkout at the project root with no untracked files under force-app.')
  }
}

async function checkTargets(directory: string, head: string, patch: string) {
  if (!patch || Buffer.byteLength(patch) > 256 * 1024 || patch.includes('\0')) throw new Error()
  const stats = await git(directory, ['apply', '--numstat', '-z', '-'], patch)
  const paths = stats.split('\0').slice(0, -1).map(row => row.replace(/^\d+\t\d+\t/, ''))
  const excerpts = await readExcerpts(directory, head, paths.map(path => ({ path })))
  if (paths.length !== excerpts.length) throw new Error()
  for (const { path, originalBlob, text } of excerpts) {
    if (!patch.includes('diff --git a/' + path + ' b/' + path + '\nindex ' + originalBlob + '..')) throw new Error()
    let current = directory
    for (const part of path.split('/')) {
      current = join(current, part)
      if ((await lstat(current)).isSymbolicLink()) throw new Error()
    }
    const actual = await readFile(current, 'utf8')
    if (actual !== text && actual !== text.replace(/(?<!\r)\n/g, '\r\n')) throw new Error()
  }
  return paths
}

/** Only accept a verified makePatch result. Git checks every hunk before changing any file. */
export async function applyVerifiedPatch(directory: string, head: string, patch: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted()
  try {
    const paths = await checkTargets(directory, head, patch)
    if (await cleanRevision(directory) !== head) throw new Error()
    // Do not interrupt Git halfway through writing multiple files.
    signal.throwIfAborted()
    await git(directory, ['apply', '--whitespace=nowarn', '-'], patch)
    return paths
  } catch {
    signal.throwIfAborted()
    throw new NimbaError('RECOVERY_PATCH', 'Could not apply the verified Apex repair. Check the current revision and local changes.')
  }
}
