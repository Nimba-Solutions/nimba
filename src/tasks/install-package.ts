import type { Logger, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { originRepository } from '../github/checkout.js'
import { latestRelease, newestRelease, previousProductionRelease, settle } from '../github/releases.js'
import type { PackageSettings } from '../metadata/package-xml.js'
import { releasedPackage } from '../packages/dependencies.js'
import { installPackage, type InstallSettings, type PackageVersion, type Retries } from '../packages/install.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

/** The options that decide how a package is installed, for every task that installs one. */
export const installSettings: OptionSpecs = {
  security_type: { type: 'string', enum: ['FULL', 'CUSTOM', 'NONE', 'PUSH'], default: 'FULL',
    description: 'Who gets access: every profile (FULL), administrators only (NONE), no profile (PUSH) or custom profiles (CUSTOM).' },
  name_conflict_resolution: { type: 'string', enum: ['Block', 'RenameMetadata'], default: 'Block', description: 'What an unlocked package does when a name is taken.' },
  activate_remote_site_settings: { type: 'boolean', default: true, description: 'Activate the remote sites in the package.' },
  apex_compile_type: { type: 'string', enum: ['all', 'package'], description: 'For an unlocked package, compile all Apex in the org or only the Apex in the package.' },
  upgrade_type: { type: 'string', enum: ['delete-only', 'deprecate-only', 'mixed'], description: 'What an unlocked package upgrade does with removed components.' },
}

/** How a log shows the ID of a package version, for every task that installs one. */
export const urlFormat: OptionSpecs = {
  base_package_url_format: { type: 'string', description: 'How the log shows the ID of a package version, such as a link. {} stands for the ID. Defaults to the ID alone.' },
}
export const shownId = (versionId: string, format = '{}') => format.replaceAll('{}', versionId)

type Options = InstallSettings & Partial<Retries> & {
  version: string; version_number?: string; name?: string; namespace?: string | null; base_package_url_format?: string
}

export class InstallPackage extends OrgTask<Options> {
  static override description = 'Install a package version, unless the org already has it.'
  static override optionsSchema: OptionSpecs = {
    version: { type: 'string', required: true, description: 'The version to install, as a number such as "1.2" or an ID that starts with 04t. latest and latest_beta find the newest release of this project on GitHub, without and with betas. previous finds the release before the latest one.' },
    version_number: { type: 'string', description: 'The number to show in the log when version is an ID.' },
    namespace: { type: ['string', 'null'], description: 'The namespace of the package. Required with a version number, and for a release that records no version ID.' },
    name: { type: 'string', description: 'What to call the package in the log.' },
    password: { type: 'string', description: 'The installation key.' },
    ...installSettings,
    ...urlFormat,
    retries: { type: 'number', description: 'How often to try again while a new version is not available yet. Defaults to 20.' },
    retry_interval: { type: 'number', description: 'Seconds before the first retry. Defaults to 5.' },
    retry_interval_add: { type: 'number', description: 'Seconds added before each further retry. Defaults to 30. Each wait is capped at 30 seconds.' },
  }
  static override outputs = { installed: { type: 'boolean' as const, description: 'False when the org already had the version.' } }

  static installable: Installable = {
    repeatable: true,
    kind: 'managed',
    title: ({ name, namespace, version, version_number: number }, project) => {
      const own = (project.package ?? {}) as { namespace?: string | null } & PackageSettings
      const ownName = namespace && namespace === own.namespace ? own.name_managed ?? own.name : undefined
      return `Install ${name ?? ownName ?? namespace ?? 'Package'} ${number ?? version}`
    },
    pin: async ({ version, namespace, ...options }, projectDir, logger) =>
      ({ ...options, ...isRelease(version) ? await fromRelease(version, namespace as string | null, projectDir, logger) : { version, namespace } }),
    files: async ({ password }) => {
      if (password) throw new NimbaError('NOT_PUBLISHABLE', 'A release would store the installation key as plain text.')
      return []
    },
  }

  async execute(): Promise<TaskResult> {
    const { version: asked, version_number, namespace, name, base_package_url_format: format, retries, retry_interval, retry_interval_add, ...settings } = this.options
    const found: InOptions = isRelease(asked) ? await fromRelease(asked, namespace, this.ctx.projectDir, this.logger) : { version: asked, version_number, namespace }
    const wanted = packageVersion(found.version, found.namespace)
    this.logger.info('versionId' in wanted
      ? `Checking ${[name ?? 'the package', found.version_number].filter(Boolean).join(' ')} (${shownId(wanted.versionId, format)}).`
      : `Checking ${name ?? `${wanted.namespace} ${wanted.version}`}.`)
    const installed = await installPackage(this.org, wanted, settings, {
      logger: this.logger, signal: this.ctx.signal,
      ...retries !== undefined && { retries },
      ...retry_interval !== undefined && { retry_interval },
      ...retry_interval_add !== undefined && { retry_interval_add },
    })
    return { success: true, data: { installed } }
  }
}

/** The releases of the project that `version` can name. */
const releases = { latest: latestRelease, latest_beta: newestRelease, previous: previousProductionRelease }
type ReleaseName = keyof typeof releases
const isRelease = (version: unknown): version is ReleaseName => typeof version === 'string' && Object.hasOwn(releases, version)

/** The options that install a release of the project. */
async function fromRelease(version: ReleaseName, namespace: string | null | undefined, projectDir: string, logger: Logger): Promise<InOptions> {
  const repository = await originRepository(projectDir)
  const release = await releases[version](repository)
  if (!release) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no ${version === 'previous' ? 'release before the latest one' : 'release to install'}.`)
  logger.info(`Using the release ${release.name}, ${release.html_url}`)
  const found = releasedPackage(await settle(repository, release), namespace ?? undefined, repository.url)
  return { ...inOptions(found), ...'versionId' in found && { version_number: release.name } }
}

/** A package version as the options that ask for it. */
type InOptions = { version: string; version_number?: string; namespace?: string | null }
export const inOptions = (version: PackageVersion): InOptions => 'versionId' in version ? { version: version.versionId } : version

function packageVersion(version: string, namespace?: string | null): PackageVersion {
  if (/^04t\w{12}(\w{3})?$/.test(version)) return { versionId: version }
  if (!namespace) throw new NimbaError('NAMESPACE_REQUIRED', 'Set the namespace of the package, or give a version ID that starts with 04t.')
  return { namespace, version }
}
