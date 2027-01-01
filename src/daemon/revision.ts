import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { NimbaError } from '../errors.js'

/** An ignored local overlay can change the task as completely as a different commit. */
export async function assertRevision(root: string, revision: string): Promise<void> {
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args,
  ], {
    cwd: root, windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    },
  })).stdout
  try {
    const [top, head] = (await git('rev-parse', '--show-toplevel', 'HEAD')).trimEnd().split(/\r?\n/)
    if (!top || await realpath(top) !== await realpath(root) || head !== revision) throw new Error()
    const entries = (await git('ls-files', '--stage', '-v', '-z')).split('\0').filter(Boolean)
    if (!entries.some(line => line.endsWith('\tnimba.yml'))
      || entries.some(line => !/^H 100(?:644|755) [a-f0-9]+ 0\t/.test(line))) throw new Error()
    if (await git('status', '--porcelain=v1', '--ignored', '--untracked-files=all', '--ignore-submodules=none')) throw new Error()
    if ((await git('rev-parse', 'HEAD')).trim() !== revision) throw new Error()
  } catch {
    throw new NimbaError('REMOTE_REVISION', 'Use the pinned commit in a clean checkout with no ignored files, links or submodules.')
  }
}
