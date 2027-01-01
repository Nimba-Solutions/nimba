import yaml from 'js-yaml'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { latestRelease, newestRelease, releaseOfTag, settle, type Release } from './releases.js'
import type { Repository } from './repository.js'

/** The ways to find a version of a repository, by CumulusCI's names. */
const resolvers = [
  'tag', 'latest_release', 'latest_beta', 'unmanaged',
  'commit_status_exact_branch', 'commit_status_release_branch', 'commit_status_previous_release_branch', 'commit_status_default_branch',
  'unlocked_exact_branch', 'unlocked_release_branch', 'unlocked_previous_release_branch', 'unlocked_default_branch',
] as const
export type Resolver = (typeof resolvers)[number]
/** The ones that can find a beta of a managed package, which an org can never upgrade. */
export const findsBetas = (resolver: Resolver) => resolver === 'latest_beta' || resolver.startsWith('commit_status_')

/** `project.dependency_resolutions`: strategies, each a list of resolvers to try in turn, and other names for them. */
const ResolutionsSchema = z.object({ resolution_strategies: z.record(z.string(), z.array(z.enum(resolvers))).nullish() }).catchall(z.string().nullish())
/** As in CumulusCI. */
export const standardResolutions = {
  production: 'latest_release',
  preproduction: 'latest_release',
  resolution_strategies: {
    latest_release: ['tag', 'latest_release', 'unmanaged'],
    include_beta: ['tag', 'latest_beta', 'latest_release', 'unmanaged'],
    commit_status: [
      'tag', 'commit_status_exact_branch', 'commit_status_release_branch', 'commit_status_previous_release_branch', 'commit_status_default_branch',
      'latest_beta', 'latest_release', 'unmanaged',
    ],
    unlocked: ['unlocked_exact_branch', 'unlocked_release_branch', 'unlocked_previous_release_branch', 'unlocked_default_branch'],
  } satisfies Record<string, Resolver[]>,
}

/** The resolvers that a strategy tries, in order. A project's own settings go before the standard ones. */
export function resolversOf(strategy: string, settings?: unknown): Resolver[] {
  const { data: own, error } = ResolutionsSchema.safeParse(settings ?? {})
  if (!own) throw new NimbaError('INVALID_OPTIONS', `dependency_resolutions is not valid.\n${z.prettifyError(error)}`)
  const { resolution_strategies: ownStrategies, ...ownNames } = own
  const { resolution_strategies: standard, ...standardNames } = standardResolutions
  const named = { ...standardNames, ...Object.fromEntries(Object.entries(ownNames).filter(([, name]) => name)) } as Record<string, string>
  const all = { ...standard, ...ownStrategies } as Record<string, Resolver[]>
  const name = Object.hasOwn(named, strategy) ? named[strategy]! : strategy
  if (!Object.hasOwn(all, name)) {
    throw new NimbaError('INVALID_OPTIONS', `There is no resolution strategy ${name}. There are ${[...Object.keys(named), ...Object.keys(all)].join(', ')}.`)
  }
  return all[name]!
}

/** How to choose the version of a repository. `branch` and `prefix` describe the project that asks. */
export type Resolution = {
  strategy: string
  /** The project's `dependency_resolutions`. */
  resolutions?: unknown
  /** Leaves out resolvers of the strategy. */
  allows?: (resolver: Resolver) => boolean
  branch?: string
  prefix?: string
}

/** What the first resolver of the strategy finds that finds anything. Only the resolver `tag` looks at the tag. */
export async function resolveRelease(repository: Repository, tag: string | undefined, resolution: Resolution): Promise<Release> {
  const { strategy, resolutions, allows = () => true } = resolution
  const stack = resolversOf(strategy, resolutions).filter(allows)
  const testPackage = testPackages(repository, resolution)
  for (const resolver of stack) {
    const found = await find(resolver)
    if (found) return found
  }
  throw new NimbaError('PACKAGE_NOT_FOUND', `The resolution strategy ${strategy} finds no version of ${repository.url}. It looks for ${stack.join(', ') || 'nothing'}.`)

  async function find(resolver: Resolver): Promise<Release | undefined> {
    if (resolver === 'tag') return tag ? taggedRelease(repository, tag) : undefined
    if (resolver === 'unmanaged') return defaultBranch(repository)
    if (resolver !== 'latest_release' && resolver !== 'latest_beta') return testPackage(resolver)
    const release = await (resolver === 'latest_beta' ? newestRelease(repository) : latestRelease(repository))
    return release && settle(repository, release)
  }
}

/** The release with this tag. */
export async function taggedRelease(repository: Repository, tag: string): Promise<Release> {
  const found = await releaseOfTag(repository, tag)
  if (!found) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no release for the tag ${tag}.`)
  return settle(repository, found)
}

async function defaultBranch(repository: Repository): Promise<Release> {
  const head = await repository.get<Commit>('commits/HEAD')
  if (!head) throw new NimbaError('REPOSITORY_NOT_FOUND', `${repository.url} does not exist, or the token cannot read it.`)
  return { commit: head.sha }
}

/** The package version that a build recorded in a commit's status. Only the last status with this context counts. */
export async function packageOfCommit(repository: Repository, commit: string, context: string): Promise<string | undefined> {
  const statuses = await repository.list<{ context: string; state: string; description: string | null }>(`commits/${commit}/statuses`)
  const latest = statuses.find(status => status.context === context)
  return latest?.state === 'success' ? /version_id: (04t\w{12,15})/.exec(latest.description ?? '')?.[1] : undefined
}

type Commit = { sha: string; parents: { sha: string }[] }
const depth = 5

/**
 * Finds the test package that a build made on a branch of the repository. For a project on `feature/12__x`, the exact
 * branch has the same name, the release branch is `feature/12`, and the previous ones are the two releases before that.
 */
function testPackages(repository: Repository, { strategy, branch, prefix }: Resolution) {
  let settings: ReturnType<typeof gitSettings> | undefined
  const searched = new Set<string>()
  return async (resolver: Resolver): Promise<Release | undefined> => {
    if (!prefix) throw new NimbaError('INVALID_OPTIONS', `Set prefix_feature to use the resolution strategy ${strategy}.`)
    const git = await (settings ??= gitSettings(repository))
    const context = resolver.startsWith('unlocked_') ? git.unlocked_context : git['2gp_context']
    const name = branch?.startsWith(prefix) ? branch.slice(prefix.length) : ''
    const release = /^(\d+)(?:__|$)/.exec(name)?.[1]
    const where = resolver.replace(/^(commit_status|unlocked)_/, '')
    const refs = where === 'default_branch' ? ['HEAD']
      : (where === 'exact_branch' ? [name] : !release ? [] : where === 'release_branch' ? [release] : [1, 2].map(back => String(Number(release) - back)))
        .filter(Boolean).map(name => git.prefix_feature + name)
    for (const ref of refs) {
      // The exact branch can be the release branch too.
      const search = `${context} ${ref}`
      if (searched.has(search)) continue
      searched.add(search)
      const found = await testPackageOn(repository, ref, context)
      if (found) return found
    }
    return undefined
  }
}

async function testPackageOn(repository: Repository, ref: string, context: string): Promise<Release | undefined> {
  let commit = await repository.get<Commit>(`commits/${encodeURIComponent(ref)}`)
  for (let checked = 0; commit && checked < depth; checked++) {
    const versionId = await packageOfCommit(repository, commit.sha, context)
    if (versionId) return { commit: commit.sha, versionId, secondGeneration: true }
    const parent: { sha: string } | undefined = commit.parents[0]
    commit = parent && await repository.get<Commit>(`commits/${parent.sha}`)
  }
  return undefined
}

/** Where a repository describes itself. A dependency can be a CumulusCI project that was never imported. */
export const projectFiles = ['nimba.yml', 'cumulusci.yml']

const text = (standard: string) => z.string().nullish().transform(value => value ?? standard)
const GitSettings = z.object({
  prefix_feature: text('feature/'), '2gp_context': text('Build Feature Test Package'), unlocked_context: text('Build Unlocked Test Package'),
})

/** The branch prefix and build names that a repository sets, or the standard ones. */
async function gitSettings(repository: Repository): Promise<z.infer<typeof GitSettings>> {
  let file: { content: string } | undefined
  for (const name of projectFiles) file ??= await repository.get<{ content: string }>(`contents/${name}`)
  const settings = file && yaml.load(Buffer.from(file.content, 'base64').toString('utf8')) as { project?: { git?: unknown } } | undefined
  return GitSettings.parse(settings?.project?.git ?? {})
}
