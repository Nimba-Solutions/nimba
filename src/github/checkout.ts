import { execFile } from 'node:child_process'
import { NimbaError } from '../errors.js'
import { gitHubToken } from '../services/github.js'
import { Repository } from './repository.js'

/** The repository that the project was cloned from. */
export async function originRepository(directory: string): Promise<Repository> {
  const origin = await git(directory, 'remote', 'get-url', 'origin')
  if (!origin) throw new NimbaError('NO_REPOSITORY', `${directory} has no git remote named origin.`)
  return chosenRepository(webAddress(origin))
}

/** A repository that the user chose, so its host gets the token. */
export function chosenRepository(url: string): Repository {
  let token: Promise<string | undefined> | undefined
  return new Repository(url, async host => host === new URL(url).host ? token ??= gitHubToken() : undefined)
}

export async function currentCommit(directory: string): Promise<string> {
  const commit = await git(directory, 'rev-parse', 'HEAD')
  if (!commit) throw new NimbaError('NO_COMMIT', `${directory} has no git commit.`)
  return commit
}

/** A commit as GitHub has it, so nothing is read or written for one that was never pushed. */
export async function pushedCommit<T extends { sha: string }>(repository: Repository, commit: string): Promise<T> {
  const found = await repository.get<T>(`commits/${commit}`)
  if (!found) throw new NimbaError('COMMIT_NOT_FOUND', `${repository.url} has no commit ${commit}. Push it first.`)
  return found
}

/** The checked out branch, or undefined when a commit is checked out by itself, as CI often does. */
export const currentBranch = (directory: string) => git(directory, 'symbolic-ref', '--short', '-q', 'HEAD')

/** The https address of a remote, without the user name or token it may hold. */
function webAddress(remote: string): string {
  const [, sshHost, sshPath] = /^(?:ssh:\/\/)?[^@/]+@([^:/]+)(?::\d+(?=\/))?[:/](.+)$/.exec(remote) ?? []
  if (sshHost) return `https://${sshHost}/${sshPath!.replace(/\.git$/, '')}`
  if (!/^https?:/.test(remote)) throw new NimbaError('INVALID_REPOSITORY', 'The git remote origin is not a repository on a GitHub server.')
  const { origin, pathname } = new URL(remote)
  return origin + pathname.replace(/\.git$/, '')
}

const git = (cwd: string, ...args: string[]) => new Promise<string | undefined>(resolve =>
  execFile('git', args, { cwd }, (error, output) => resolve(error ? undefined : output.trim())))
