import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { findsBetas, resolversOf, type Resolver } from '../github/resolution.js'
import { sourcePath, withPackage } from '../metadata/source.js'
import type { Ignored, Installation } from '../packages/dependencies.js'
import { installPackage, type InstallSettings } from '../packages/install.js'
import { defaultStrategy, resolutionOptions, withDependencies, type ResolutionOptions } from './dependency-options.js'
import { Deploy } from './deploy.js'
import { inOptions, installSettings, shownId, urlFormat } from './install-package.js'
import type { Freezable, FrozenStep } from './installable.js'
import { OrgTask } from './task.js'

type Options = Omit<InstallSettings, 'password'> & ResolutionOptions & {
  dependencies: unknown[]
  ignore_dependencies?: Ignored[]
  packages_only?: boolean
  include_beta?: boolean
  prefer_2gp_from_release_branch?: boolean
  base_package_url_format?: string
}

export class UpdateDependencies extends OrgTask<Options> {
  static override description = 'Install the packages and deploy the source that a project depends on.'
  static override optionsSchema: OptionSpecs = {
    dependencies: { type: 'array', required: true, description: 'What to install, in order. Each entry has a github, zip_url, version_id, or namespace and version.' },
    ignore_dependencies: { type: 'array', description: 'Dependencies to leave out wherever they appear. Each entry has a github or a namespace.' },
    packages_only: { type: 'boolean', default: false, description: 'Install packages, and leave out source.' },
    ...resolutionOptions,
    include_beta: { type: 'boolean', description: 'True is the same as resolution_strategy include_beta. False leaves beta releases out of any strategy.' },
    prefer_2gp_from_release_branch: { type: 'boolean', description: 'False leaves betas and the test packages of branches out of any strategy. True changes nothing.' },
    ...installSettings,
    ...urlFormat,
  }
  static override outputs = { installed: { type: 'array' as const, description: 'What was installed or deployed. It leaves out packages the org already had.' } }

  /** Each dependency becomes a step with the version it has when the release is published. */
  static freezable: Freezable = {
    freeze: (options, { projectDir, filesDir, folder, logger, devHub }) => {
      const { dependencies, ignore, packages_only, resolution, allows, settings } = parts(options as Options)
      return withDependencies(dependencies, resolution, { projectDir, devHub, logger, ignore, allows }, async items => {
        const steps: FrozenStep[] = []
        for (const item of wanted(items, packages_only)) steps.push(await frozen(item, settings, String(steps.length + 1), { filesDir, folder }))
        return steps
      })
    },
  }

  async execute(): Promise<TaskResult> {
    const { dependencies, ignore, packages_only, resolution, allows, settings } = parts(this.options)
    const { projectDir, devHub } = this.ctx
    if (dependencies.length) {
      const count = dependencies.length === 1 ? '1 dependency' : `${dependencies.length} dependencies`
      this.logger.info(`Resolving ${count} with the ${resolution.resolution_strategy ?? defaultStrategy} strategy.`)
    }
    return withDependencies(dependencies, resolution, { projectDir, devHub, logger: this.logger, ignore, allows: this.safely(resolution, allows) }, async resolved => {
      const items = wanted(resolved, packages_only)
      if (!dependencies.length) this.logger.info('No dependencies were specified.', { summary: 'No dependencies' })
      else if (!resolved.length) this.logger.info('No dependencies remain after resolution.', { summary: 'No dependencies' })
      const excluded = resolved.length - items.length
      if (excluded) this.logger.info(`Skipped ${excluded} source ${excluded === 1 ? 'dependency' : 'dependencies'} because packages_only is enabled.`, { summary: `${excluded} skipped` })
      if (items.length) this.logger.info(`Install order\n${items.map((item, i) => `  ${i + 1}  ${described(item, this.options.base_package_url_format)}`).join('\n')}`,
        { summary: items.length === 1 ? '1 dependency' : `${items.length} dependencies` })
      const passwords = new Map(items.map(item => [item, password(item)]))
      const installed: string[] = []
      for (const item of items) {
        if (await this.install(item, { ...settings, password: passwords.get(item) })) installed.push(item.label)
      }
      return { success: true, data: { installed } }
    })
  }

  /** A beta cannot be upgraded, so an org that is kept gets releases only. */
  private safely({ resolution_strategy: strategy = defaultStrategy, dependency_resolutions }: ResolutionOptions, allows: (resolver: Resolver) => boolean) {
    if (this.org.identity.kind === 'scratch' || !resolversOf(strategy, dependency_resolutions).some(resolver => allows(resolver) && findsBetas(resolver))) return allows
    this.logger.warn(`${strategy} installs betas, and this is not a scratch org. Using releases only.`)
    return (resolver: Resolver) => allows(resolver) && !findsBetas(resolver)
  }

  private async install(item: Installation, settings: InstallSettings): Promise<boolean> {
    if (item.type === 'package') {
      const label = item.packageName && !item.versionNumber && 'versionId' in item.version ? item.packageName : item.label
      const installed = await installPackage(this.org, item.version, settings, { logger: this.logger, signal: this.ctx.signal, label })
      if (installed) this.logger.info(`Installed ${label}.`)
      return installed
    }
    const { type, label, name, projectDir, ...options } = item
    this.logger.info(`Deploying ${label}.`)
    const result = await new Deploy({ ...this.ctx, projectDir }, options).run()
    if (!result.success) throw new NimbaError('DEPENDENCY_FAILED', `${label}: ${result.error?.message}`, { cause: result.error })
    return true
  }
}

/** A dependency for the log, with the ID of its package version when that is known. */
function described(item: Installation, format?: string): string {
  if (item.type === 'source') return `${item.label} (source)`
  const versionId = 'versionId' in item.version ? item.version.versionId : item.versionId
  if (!versionId) return item.label
  const id = shownId(versionId, format)
  if (item.label === versionId) return id
  const label = item.label.endsWith(' ' + versionId) ? item.label.slice(0, -versionId.length - 1) : item.label
  return `${label} · ${id}`
}

function parts({ dependencies, ignore_dependencies: ignore, packages_only, include_beta, prefer_2gp_from_release_branch, base_package_url_format: _, ...rest }: Options) {
  const allows = (resolver: Resolver) => (include_beta !== false || resolver !== 'latest_beta') && (prefer_2gp_from_release_branch !== false || !findsBetas(resolver))
  const { github_token, prefix_feature, resolution_strategy: named, dependency_resolutions, dependency_pins, ...settings } = rest
  const resolution: ResolutionOptions = { github_token, prefix_feature, dependency_resolutions, dependency_pins, resolution_strategy: include_beta ? 'include_beta' : named }
  return { dependencies, ignore, packages_only, resolution, allows, settings }
}

const wanted = (items: Installation[], packagesOnly = false) => items.filter(item => !packagesOnly || item.type === 'package')

/** `key` is the place of the dependency in the list, from 1. */
async function frozen(item: Installation, settings: Omit<InstallSettings, 'password'>, key: string, { filesDir, folder }: { filesDir: string; folder: string }): Promise<FrozenStep> {
  if (item.type === 'package') {
    if (item.password_env_name) throw new NimbaError('NOT_PUBLISHABLE', `${item.label} needs an installation key, and a release would store it as plain text.`)
    return { key, name: item.name, kind: 'managed', classPath: 'nimba.InstallPackage', options: { ...settings, ...inOptions(item.version), name: item.label } }
  }
  const path = `${folder}/${key}`
  const { type, label, name, projectDir, path: source, ...options } = item
  // The package is converted here, because the release does not have the sfdx-project.json of the other project.
  await withPackage(await sourcePath({ path: source }, projectDir), projectDir, directory => cp(directory, join(filesDir, path), { recursive: true }))
  return { key, name, kind: 'metadata', classPath: 'nimba.Deploy', options: { ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)), path } }
}

/** Read before anything is installed, so a missing key does not stop the task halfway. */
function password(item: Installation): string | undefined {
  if (item.type !== 'package' || !item.password_env_name) return undefined
  const value = process.env[item.password_env_name]
  if (!value) throw new NimbaError('PASSWORD_REQUIRED', `Set the environment variable ${item.password_env_name} to the installation key of ${item.label}.`)
  return value
}
