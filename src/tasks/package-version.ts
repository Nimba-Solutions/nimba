import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { originRepository } from '../github/checkout.js'
import { newestRelease, productionRelease, settle, versionOf } from '../github/releases.js'
import { injectNamespace, stripNamespace } from '../metadata/namespace.js'
import { addStaticResources, removeFeatureParameters } from '../metadata/package-content.js'
import { changeFiles, sourcePath, withPackage, type FileChange } from '../metadata/source.js'
import { cleanMetaXml } from '../metadata/transforms.js'
import { listOption, toList } from '../options.js'
import { buildOrg, readFiles, type BuildOrg } from '../packages/build-org.js'
import { createVersion, namespacesOf, promoteVersion, type NewVersion } from '../packages/create.js'
import { packageNameOf } from '../packages/dependencies.js'
import { readShape } from '../salesforce/scratch-definition.js'
import { dependencyVersions, resolutionOptions, type ResolutionOptions } from './dependency-options.js'
import { OrgTask } from './task.js'

const latestRelease = 'latest_github_release'
type CreateOptions = Omit<NewVersion, 'dependencies' | 'build_org'> & ResolutionOptions & {
  path?: string
  org_definition?: string
  prefix_release?: string
  dependencies?: string | (string | object)[]
  create_unlocked_dependency_packages?: boolean
  static_resource_path?: string
  unpackaged_directory?: string | null
}

export class CreatePackageVersion extends OrgTask<CreateOptions> {
  static override description = 'Build a version of an unlocked or managed second-generation package. The org is the Dev Hub.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', description: 'The folder with the source of the package. Defaults to the default package directory in sfdx-project.json.' },
    org_definition: { type: 'string', description: 'A scratch org definition file, such as orgs/release.json. The version is built in an org with its edition, features and settings.' },
    package_name: { type: 'string', required: true, pattern: '^\\S', description: 'The name of the package. The Dev Hub gets a new package if it has none with this name.' },
    package_type: { type: 'string', required: true, enum: ['Unlocked', 'Managed'], description: 'The type of package.' },
    namespace: { type: ['string', 'null'], description: 'The namespace of the package.' },
    version_name: { type: 'string', default: 'Release', description: 'The name of the version.' },
    version_base: { type: 'string', description: `The version to count from, or ${latestRelease} for the latest release on GitHub. Defaults to the highest version of the package.` },
    version_type: { type: 'string', enum: ['major', 'minor', 'patch', 'build'], default: 'build', description: 'The part of the number to raise.' },
    skip_validation: { type: 'boolean', default: false, description: 'Build faster, a version that cannot be promoted.' },
    org_dependent: { type: 'boolean', default: false, description: 'Make an unlocked package that relies on metadata in the org.' },
    post_install_script: { type: ['string', 'null'], description: 'The Apex class to run after a managed package is installed.' },
    uninstall_script: { type: ['string', 'null'], description: 'The Apex class to run when a managed package is uninstalled.' },
    install_key: { type: 'string', description: 'The key that people need to install the version, and the unlocked packages built for it.' },
    force_upload: { type: 'boolean', default: false, description: 'Build even if a version with the same files exists.' },
    ancestor_id: { type: 'string', description: `The ID, which starts with 04t, of the version that a managed version upgrades, or ${latestRelease} for the latest release on GitHub.` },
    prefix_release: { type: 'string', description: `How the tags of releases start. ${latestRelease} needs it.` },
    dependencies: listOption('What this version needs: package version IDs, which start with 04t, or dependencies as in update_dependencies. '
      + 'The second kind is left out with skip_validation or org_dependent, as Salesforce does not check it then.'),
    create_unlocked_dependency_packages: { type: 'boolean', default: false,
      description: 'Build an unlocked package from each dependency that is source, and from each folder in the pre folder of unpackaged_directory, and make this version need it.' },
    unpackaged_directory: { type: ['string', 'null'], description: 'The folder with the metadata that is not in the package. Defaults to unpackaged.' },
    static_resource_path: { type: 'string', description: 'A folder whose subfolders each become a zipped static resource in the package. Each needs its .resource-meta.xml file beside it.' },
    ...resolutionOptions,
  }
  static override outputs = {
    package_id: { type: 'string' as const }, request_id: { type: 'string' as const },
    package2_version_id: { type: 'string' as const, description: 'The ID of the version in the Dev Hub, which starts with 05i.' },
    subscriber_package_version_id: { type: 'string' as const, description: 'The ID to install the version by.' },
    version_number: { type: 'string' as const },
    dependencies: { type: 'array' as const, description: 'The versions it needs, each as a version_id.' },
    install_key: { type: 'string' as const, description: 'The install_key option, if it is set.' },
  }

  protected override validate() {
    const { package_type: type, org_dependent, post_install_script, uninstall_script, ancestor_id } = this.options
    if (type === 'Managed' && org_dependent) throw new NimbaError('INVALID_OPTIONS', 'Only an unlocked package can be org-dependent.')
    if (type === 'Unlocked' && (post_install_script || uninstall_script || ancestor_id)) {
      throw new NimbaError('INVALID_OPTIONS', 'Only a managed package can have install scripts or an ancestor.')
    }
  }

  async execute(): Promise<TaskResult> {
    const { projectDir, signal } = this.ctx
    const { org_definition: file } = this.options
    const build_org = file === undefined ? undefined : await buildOrg(readShape(resolve(projectDir, file)), this.org.connection.getApiVersion())
    const { namespace, package_type, static_resource_path } = this.options
    const files = await withPackage(await sourcePath(this.options, projectDir), projectDir, async directory => {
      // The build org has the package's namespace, and the package itself is not installed there.
      await changeFiles(directory, [...namespace ? [injectNamespace({ namespace, managed: false, namespacedOrg: true })] : [], cleanMetaXml])
      if (static_resource_path !== undefined) await addStaticResources(directory, resolve(projectDir, static_resource_path))
      if (package_type === 'Unlocked') await removeFeatureParameters(directory)
      return readFiles(directory)
    })
    // The dependencies come last, because they can build packages.
    const version = { ...this.options, ...await this.fromLatestRelease(), build_org, dependencies: await this.dependencies(build_org) }
    const created = await createVersion(this.org, files, version, this.logger, signal)
    this.logger.info(`Created version ${created.version_number}, ${created.subscriber_package_version_id}.`)
    return { success: true, data: { ...created, dependencies: version.dependencies.map(version_id => ({ version_id })), ...this.options.install_key && { install_key: this.options.install_key } } }
  }

  /** The version to count from and the ancestor. A first-generation release cannot be an ancestor. */
  private async fromLatestRelease(): Promise<Pick<NewVersion, 'version_base' | 'ancestor_id'>> {
    const { version_base, ancestor_id, prefix_release } = this.options
    if (version_base !== latestRelease && ancestor_id !== latestRelease) return {}
    if (!prefix_release) throw new NimbaError('INVALID_OPTIONS', `Set prefix_release to use ${latestRelease}.`)
    const repository = await originRepository(this.ctx.projectDir)
    const release = await productionRelease(repository, prefix_release)
    const { versionId, secondGeneration } = release ? await settle(repository, release) : {}
    this.logger.info(`The latest release is ${release?.tag_name ?? 'not there yet'}.`)
    if (secondGeneration && !versionId) throw new NimbaError('RELEASE_NOT_FOUND', `The tag ${release?.tag_name} names no package version ID.`)
    return {
      ...version_base === latestRelease && { version_base: release ? versionOf(release.tag_name, prefix_release) : '0.0' },
      ...ancestor_id === latestRelease && { ancestor_id: secondGeneration ? versionId : undefined },
    }
  }

  private async dependencies(build_org: BuildOrg | undefined): Promise<string[]> {
    const { dependencies: given = [], skip_validation, org_dependent, create_unlocked_dependency_packages: buildSource } = this.options
    const { projectDir } = this.ctx
    const list = typeof given === 'string' ? toList(given) : given
    const ids = list.filter(entry => typeof entry === 'string')
    if (skip_validation || org_dependent) return ids
    const rest = list.filter(entry => typeof entry !== 'string')
    const run = { projectDir, logger: this.logger, devHub: async () => this.org }
    const bundles = await this.unpackagedPre()
    if (!buildSource) {
      if (bundles.length) this.logger.info(`${bundles.join(', ')} is source, not a package, so the version does not record it.`)
      return rest.length ? [...new Set([...ids, ...await dependencyVersions(this.org, rest, this.options, run)])] : ids
    }
    const { owner, name: repo } = bundles.length ? await originRepository(projectDir) : {}
    const needed = new Set([...ids, ...await dependencyVersions(this.org, rest, this.options, run,
      async (item, before) => {
        const { namespace_inject: namespace, namespace_strip: strip, unmanaged } = item
        const managed = !!namespace && !(unmanaged ?? !(await namespacesOf(this.org, [...ids, ...before])).has(namespace))
        const changes = [injectNamespace({ namespace: namespace ?? '', managed, namespacedOrg: false }), ...strip ? [stripNamespace(strip)] : []]
        return this.buildUnlocked(packageNameOf(item), await sourcePath(item, item.projectDir), item.projectDir, changes, [...ids, ...before], build_org)
      })])
    for (const bundle of bundles) {
      const changes = [injectNamespace({ namespace: '', managed: false, namespacedOrg: false })]
      needed.add(await this.buildUnlocked(`${owner}/${repo} ${bundle}`, join(projectDir, bundle), projectDir, changes, [...needed], build_org))
    }
    return [...needed]
  }

  /** The folders to deploy before the package, as paths in the project. */
  private async unpackagedPre(): Promise<string[]> {
    const pre = `${this.options.unpackaged_directory?.replace(/\/+$/, '') || 'unpackaged'}/pre`
    const entries = await readdir(join(this.ctx.projectDir, pre), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    return entries.filter(entry => entry.isDirectory()).map(entry => `${pre}/${entry.name}`).sort()
  }

  /** Build an unlocked package from a folder. It has the namespace of the package that needs it. Returns the ID of the version. */
  private async buildUnlocked(package_name: string, path: string, projectDir: string, changes: FileChange[], dependencies: string[], build_org: BuildOrg | undefined): Promise<string> {
    this.logger.info(`Building the unlocked package ${package_name}.`)
    const files = await withPackage(path, projectDir, async directory => {
      await changeFiles(directory, [...changes, cleanMetaXml])
      await removeFeatureParameters(directory)
      return readFiles(directory)
    })
    const { namespace, force_upload, install_key } = this.options
    const { subscriber_package_version_id: id, version_number } = await createVersion(this.org, files, {
      package_name, package_type: 'Unlocked', namespace, version_name: 'Auto', version_type: 'minor', force_upload, install_key, dependencies, build_org,
    }, this.logger, this.ctx.signal).catch((error: unknown) => {
      const before = dependencies.length ? ` It was going to need these versions, which exist: ${dependencies.join(', ')}.` : ''
      throw new NimbaError('DEPENDENCY_FAILED', `The unlocked package ${package_name} was not built. ${error instanceof Error ? error.message : error}${before}`, { cause: error })
    })
    this.logger.info(`Created version ${version_number} of ${package_name}, ${id}.`)
    return id
  }
}

type PromoteOptions = { version_id?: string; expected_package_id?: string; promote_dependencies?: boolean; install_key?: string; prefix_beta?: string }

export class PromotePackageVersion extends OrgTask<PromoteOptions> {
  static override description = 'Release a second-generation package version, so production orgs can install it. The org is the Dev Hub.'
  static override optionsSchema: OptionSpecs = {
    version_id: { type: 'string', description: 'The ID of the version, which starts with 04t. Defaults to the newest beta release on GitHub.' },
    expected_package_id: { type: 'string', pattern: '^0Ho[a-zA-Z0-9]{12}([a-zA-Z0-9]{3})?$', description: 'Only promote a version of this package. Use its 0Ho ID.' },
    promote_dependencies: { type: 'boolean', default: false, description: 'Also release the versions it needs.' },
    install_key: { type: 'string', description: 'The installation key of the version.' },
    prefix_beta: { type: 'string', description: 'How the tags of beta releases start. Finding the newest one needs it.' },
  }
  static override outputs = {
    version_number: { type: 'string' as const }, version_id: { type: 'string' as const },
    dependencies: { type: 'array' as const, description: 'The versions it needs, each as a version_id.' },
  }

  async execute(): Promise<TaskResult> {
    const { version_id = await this.newestBeta(), expected_package_id, promote_dependencies, install_key } = this.options
    const { version_number, dependencies } = await promoteVersion(this.org, version_id, { expected_package_id, promote_dependencies, install_key, logger: this.logger })
    return { success: true, data: { version_number, version_id, dependencies: dependencies.map(id => ({ version_id: id })) } }
  }

  private async newestBeta(): Promise<string> {
    const { prefix_beta } = this.options
    if (!prefix_beta) throw new NimbaError('INVALID_OPTIONS', 'Set version_id, or prefix_beta to find the newest beta release.')
    const repository = await originRepository(this.ctx.projectDir)
    const release = await newestRelease(repository, prefix_beta)
    const versionId = release && (await settle(repository, release)).versionId
    if (!versionId) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no beta release that names a package version ID.`)
    this.logger.info(`Promoting ${versionId}, from the release ${release.name}.`)
    return versionId
  }
}
