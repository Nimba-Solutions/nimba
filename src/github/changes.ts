import { NimbaError } from '../errors.js'
import { compareVersions, parseVersion, type Version } from '../packages/versions.js'
import type { PullRequest } from './notes.js'
import { readTag, versionOf } from './releases.js'
import type { Repository } from './repository.js'

export type Prefixes = { beta: string; release: string }

/** The number of the version that a tag marks. */
export function versionOfTag(tag: string, { beta, release }: Prefixes): string {
  const prefix = [release, beta].find(prefix => tag.startsWith(prefix))
  if (prefix === undefined) throw new NimbaError('INVALID_OPTIONS', `The tag ${tag} starts with neither ${release} nor ${beta}.`)
  return versionOf(tag, prefix)
}

/** The tag of the last production release before `tag`. */
export async function previousRelease(repository: Repository, tag: string, prefixes: Prefixes): Promise<string | undefined> {
  const current = parseVersion(versionOfTag(tag, prefixes))
  const earlier = (await repository.list<{ name: string }>('tags')).flatMap(({ name }) => {
    const version = name.startsWith(prefixes.release) ? readVersion(versionOf(name, prefixes.release)) : undefined
    return version && compareVersions(version, current) < 0 ? [{ name, version }] : []
  })
  return earlier.sort((a, b) => compareVersions(b.version, a.version))[0]?.name
}

function readVersion(text: string): Version | undefined {
  try {
    return parseVersion(text)
  } catch {
    return undefined
  }
}

/** The pull requests merged into `branch` up to `tag`, and after `last` if there is one. */
export async function mergedBetween(repository: Repository, { tag, last, branch }: { tag: string; last?: string; branch: string }): Promise<PullRequest[]> {
  const to = await commitOf(repository, tag)
  const from = last === undefined ? undefined : await commitOf(repository, last)
  const pulls = await repository.list<PullRequest>(`pulls?${new URLSearchParams({ state: 'closed', base: branch, direction: 'asc' })}`)
  return pulls.filter(({ merged_at, merge_commit_sha: sha }) => {
    if (!merged_at || sha === from?.sha) return false
    // GitHub can record a merge a moment after the commit it made.
    if (sha === to.sha) return true
    const merged = Date.parse(merged_at)
    return merged <= to.date && (!from || merged > from.date)
  })
}

async function commitOf(repository: Repository, tag: string): Promise<{ sha: string; date: number }> {
  const found = await readTag(repository, tag)
  if (!found) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no tag ${tag}.`)
  const { committer } = await repository.need<{ committer: { date: string } }>(`git/commits/${found.commit}`)
  return { sha: found.commit, date: Date.parse(committer.date) }
}
