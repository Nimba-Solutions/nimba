import { NimbaError } from '../errors.js'
import { poll } from '../salesforce/poll.js'
import type { Repository } from './repository.js'

/** What a repository settles to: a commit, and the package version its release names. */
export type Release = { commit: string; name?: string; versionId?: string; secondGeneration?: boolean }
export type PublishedRelease = {
  id: number; tag_name: string; name: string; html_url: string; body: string | null; draft: boolean; prerelease: boolean
  created_at: string; published_at: string | null
}
/** What a tag marks. A tag without a message of its own has none. */
export type Tag = Omit<Release, 'name'> & { message?: string }
type GitObject = { object: { sha: string; type: string }; message?: string }

export const tagPath = (tag: string) => `git/ref/tags/${encodeURIComponent(tag)}`

export const releaseOfTag = (repository: Repository, tag: string) =>
  repository.get<PublishedRelease>(`releases/tags/${encodeURIComponent(tag)}`)

/** The release that GitHub marks as the latest. It is never a beta. */
export const latestRelease = (repository: Repository) => repository.get<PublishedRelease>('releases/latest')

/** The release published last, betas included, among those whose tag starts with `prefix`. */
export const newestRelease = async (repository: Repository, prefix = ''): Promise<PublishedRelease | undefined> =>
  (await newest(repository, 1, release => release.tag_name.startsWith(prefix)))[0]

/** The release before the last one, among those that are not betas. */
export const previousProductionRelease = async (repository: Repository): Promise<PublishedRelease | undefined> =>
  (await newest(repository, 2, release => !release.prerelease))[1]

/** The newest releases that match, newest first. GitHub lists new releases first, but not strictly within a page. */
async function newest(repository: Repository, count: number, matches: (release: PublishedRelease) => boolean): Promise<PublishedRelease[]> {
  const age = ({ published_at }: PublishedRelease) => Date.parse(published_at ?? '')
  const found: PublishedRelease[] = []
  for await (const page of repository.pages<PublishedRelease>('releases')) {
    found.push(...page.filter(release => !release.draft && matches(release)))
    if (found.length >= count) break
  }
  return found.sort((a, b) => age(b) - age(a)).slice(0, count)
}

/** The latest release, or the newest one with the prefix of a production release when the latest has another tag. */
export async function productionRelease(repository: Repository, prefix: string): Promise<PublishedRelease | undefined> {
  const latest = await latestRelease(repository)
  return !latest || latest.tag_name.startsWith(prefix) ? latest : newestRelease(repository, prefix)
}

/** The commit a tag marks, and the package version its message names. */
export async function readTag(repository: Repository, tag: string): Promise<Tag | undefined> {
  const reference = await repository.get<GitObject>(tagPath(tag))
  if (!reference) return undefined
  if (reference.object.type !== 'tag') return { commit: reference.object.sha }
  const { object, message = '' } = await repository.need<GitObject>(`git/tags/${reference.object.sha}`)
  return {
    commit: object.sha, message,
    versionId: /^version_id: (04t\w{12,15})\s*$/m.exec(message)?.[1],
    secondGeneration: /^package_type: 2GP\s*$/m.test(message),
  }
}

export async function needTag(repository: Repository, tag: string): Promise<Tag> {
  const found = await readTag(repository, tag)
  if (!found) throw new NimbaError('TAG_NOT_FOUND', `${repository.url} has no tag ${tag}.`)
  return found
}

/** Create an annotated tag, and wait until GitHub shows it. */
export async function createTag(repository: Repository, { tag, message, commit }: { tag: string; message: string; commit: string }, signal?: AbortSignal): Promise<void> {
  const { sha } = await repository.post<{ sha: string }>('git/tags', { tag, message, object: commit, type: 'commit' })
  await repository.post('git/refs', { ref: `refs/tags/${tag}`, sha })
  await poll(() => repository.get(tagPath(tag)), signal)
}

export async function settle(repository: Repository, { tag_name: tag, name }: PublishedRelease): Promise<Release> {
  return { ...await needTag(repository, tag), name }
}

export type NewRelease = { tag: string; name: string; commit: string; message: string; versionId?: string; prerelease: boolean; body?: string }

/**
 * Create an annotated tag and its release. A run that stopped partway can call this again: it goes on from
 * the tag, and leaves a finished release alone. Returns the page of the release, and whether it is new.
 */
export async function createRelease(repository: Repository, release: NewRelease, signal?: AbortSignal): Promise<{ url: string; created: boolean }> {
  const { tag, name, commit, message, versionId, prerelease, body } = release
  const tagged = await readTag(repository, tag)
  if (tagged && (tagged.commit !== commit || tagged.versionId !== versionId)) {
    throw new NimbaError('RELEASE_EXISTS', `The tag ${tag} of ${repository.url} already marks another commit or package version.`)
  }
  const existing = tagged && await releaseOfTag(repository, tag)
  if (existing) return { url: existing.html_url, created: false }
  // GitHub must show the tag first, because a release without one makes its own on the default branch.
  if (!tagged) await createTag(repository, { tag, message, commit }, signal)
  const { html_url: url } = await repository.post<PublishedRelease>('releases', { tag_name: tag, name, prerelease, ...body !== undefined && { body } })
  return { url, created: true }
}

/** `1.2 (Beta 3)` is `beta/1.2-Beta_3` as a tag. */
export const tagFor = (prefix: string, version: string) => prefix + version.replace(/ \(Beta (\d+)\)$/, '-Beta_$1')
export const versionOf = (tag: string, prefix: string) => tag.slice(prefix.length).replace(/-Beta_(\d+)$/, ' (Beta $1)')
