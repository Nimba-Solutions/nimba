import type { Logger, OptionSpecs } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { currentBranch } from '../github/checkout.js'
import type { Resolution } from '../github/resolution.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { resolveDependencies, type Ignored, type Installation } from '../packages/dependencies.js'
import type { PackageVersion } from '../packages/install.js'
import { installedPackages, parseVersion, satisfies, type InstalledPackage } from '../packages/versions.js'
import type { Org } from '../salesforce/org.js'
import { gitHubToken } from '../services/github.js'
import type { NimbaContext } from './task.js'

/** The options that decide which version of a repository a task uses. */
export const resolutionOptions: OptionSpecs = {
  resolution_strategy: { type: 'string', default: 'production',
    description: 'Which version of a repository to use: its latest release (production, preproduction or latest_release), its newest release with betas (include_beta), '
      + 'the test package of the matching branch, from a commit status (commit_status or unlocked), or a strategy from dependency_resolutions.' },
  dependency_resolutions: { type: 'object', description: 'More resolution strategies. resolution_strategies maps each name to the ways to find a version, in order. '
    + 'Another key, such as production, names the strategy it stands for. The built-in tasks read project.dependency_resolutions in nimba.yml.' },
  dependency_pins: { type: 'array', description: 'The tag to use for a repository wherever it appears. Each entry has a github and a tag. The built-in tasks read project.dependency_pins in nimba.yml.' },
  prefix_feature: { type: 'string', description: 'How the names of feature branches start in this project. commit_status and unlocked need it.' },
  github_token: { type: 'string', description: 'A token that can read the GitHub repositories. Defaults to GITHUB_TOKEN, or the token of nimba service connect.' },
}
export type ResolutionOptions = {
  resolution_strategy?: string; dependency_resolutions?: Record<string, unknown>; dependency_pins?: unknown[]; prefix_feature?: string; github_token?: string
}
type Run = Pick<NimbaContext, 'projectDir' | 'devHub'> & { logger: Logger; ignore?: readonly Ignored[]; allows?: Resolution['allows'] }

/** Resolve dependencies, and keep the source that they need while `use` runs. */
export function withDependencies<T>(dependencies: readonly unknown[], options: ResolutionOptions, run: Run, use: (items: Installation[]) => Promise<T>): Promise<T> {
  const { resolution_strategy: strategy = defaultStrategy, dependency_resolutions: resolutions, dependency_pins: pins, prefix_feature: prefix, github_token } = options
  const { projectDir, logger, ignore, allows, devHub = noDevHub } = run
  let stored: Promise<string | undefined> | undefined
  const token = async () => github_token ?? (stored ??= gitHubToken())
  return inTemporaryFolder(async workspace => use(await resolveDependencies(dependencies, {
    projectDir, workspace, token, pins, ignore, devHub, logger, resolution: { strategy, resolutions, allows, prefix, branch: await currentBranch(projectDir) },
  })))
}

export const defaultStrategy = 'production'
const noDevHub = async () => { throw new NimbaError('NO_DEV_HUB', 'This needs a Dev Hub, and there is none here. Name the package by a version ID, which starts with 04t.') }

/** Makes a package version from source, which can use the versions before it. Returns its ID. */
export type BuildSource = (item: Extract<Installation, { type: 'source' }>, before: readonly string[]) => Promise<string>

/**
 * The IDs of the package versions that dependencies need. The org supplies an ID that a release does not name.
 * Without `buildSource`, the source among the dependencies is left out.
 */
export function dependencyVersions(org: Org, dependencies: readonly unknown[], options: ResolutionOptions, run: Run, buildSource?: BuildSource): Promise<string[]> {
  return withDependencies(dependencies, options, run, async items => {
    const installed = items.some(item => item.type === 'package' && !idOf(item)) ? await installedPackages(org) : []
    // Every ID is known before the first build, because a build is a change to the Dev Hub.
    const known = items.map(item => {
      if (item.type === 'source') return undefined
      const id = idOf(item) ?? installed.find(found => isVersion(found, item.version))?.versionId
      if (!id) throw new NimbaError('DEPENDENCY_WITHOUT_ID', `The org does not have ${item.label}, so its ID is unknown. Add the version_id to the dependency.`)
      return id
    })
    const ids: string[] = []
    for (const [index, item] of items.entries()) {
      if (item.type === 'package') ids.push(known[index]!)
      else if (buildSource) ids.push(await buildSource(item, [...ids]))
      else run.logger.info(`${item.label} is source, not a package, so the version does not record it.`)
    }
    return ids
  })
}

/** Whether an installed package is exactly this version, and not a newer one. */
function isVersion(installed: InstalledPackage, wanted: PackageVersion): boolean {
  if ('versionId' in wanted || installed.namespace !== wanted.namespace) return false
  const version = parseVersion(wanted.version)
  return satisfies(installed, version) && satisfies(version, installed)
}

const idOf = (item: Extract<Installation, { type: 'package' }>) => 'versionId' in item.version ? item.version.versionId : item.versionId
