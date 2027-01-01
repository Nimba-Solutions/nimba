import { readdir } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { componentsOf, existingComponents } from '../metadata/existing-components.js'
import { deployPackage } from '../metadata/metadata-api.js'
import { injectNamespace, stripNamespace, usesOf } from '../metadata/namespace.js'
import { addStaticResources } from '../metadata/package-content.js'
import { completeManifest, packageElements, type PackageSettings } from '../metadata/package-xml.js'
import { changeFiles, exists, sourceFiles, sourcePath, withPackage, type FileChange } from '../metadata/source.js'
import { cleanMetaXml, transforms } from '../metadata/transforms.js'
import type { Members } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import type { Freezable, FrozenStep, Installable } from './installable.js'
import { OrgTask } from './task.js'

type TestLevel = 'NoTestRun' | 'RunLocalTests' | 'RunAllTestsInOrg' | 'RunSpecifiedTests'
type Options = {
  path?: string
  check_only?: boolean
  test_level?: TestLevel
  specified_tests?: List
  namespace_inject?: string | null
  namespace_strip?: string
  unmanaged?: boolean
  namespaced_org?: boolean
  clean_meta_xml?: boolean
  transforms?: unknown[]
  static_resource_path?: string
  package?: PackageSettings
  collision_check?: boolean
  rest_deploy?: boolean
}

const optionsSchema: OptionSpecs = {
  path: { type: 'string', description: 'The folder to deploy. Defaults to the default package directory in sfdx-project.json.' },
  check_only: { type: 'boolean', default: false, description: 'Validate the deployment without saving it.' },
  test_level: {
    type: 'string', enum: ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg', 'RunSpecifiedTests'], description: 'Which Apex tests to run.',
  },
  specified_tests: listOption('The test classes to run. Needs test_level RunSpecifiedTests.'),
  namespace_inject: { type: ['string', 'null'], description: 'The namespace that replaces tokens such as %%%NAMESPACE%%%. Without one they become nothing.' },
  namespace_strip: { type: 'string', description: 'A namespace to remove from file names and content.' },
  unmanaged: { type: 'boolean', description: 'Replace namespace tokens with nothing. Defaults to true unless the org has the package of namespace_inject.' },
  namespaced_org: { type: 'boolean', description: 'Fill the %%%NAMESPACED_ORG%%% tokens. Defaults to whether the org has the namespace of namespace_inject.' },
  clean_meta_xml: { type: 'boolean', default: true, description: 'Remove package versions from the metadata of code.' },
  transforms: { type: 'array', description: 'Changes to make to the files before they are deployed: clean_meta_xml, find_replace or remove_elements.' },
  package: { type: 'object', description: 'Put the components in this package of the org. Needs name, and may set name_managed, install_class and uninstall_class, as project.package does.' },
  static_resource_path: { type: 'string', description: 'A folder whose subfolders each become a zipped static resource in the deployment. Each needs its .resource-meta.xml file beside it.' },
  collision_check: { type: 'boolean', default: false, description: 'Leave a folder out when the org already has any of its components.' },
  rest_deploy: { type: 'boolean', default: false, description: 'Send the package through the REST API, which has no limit of 39 MB for the zip file as the SOAP API does.' },
}
const outputs = {
  components: { type: 'integer' as const, description: 'How many components were deployed.' },
  collisions: { type: 'object' as const, description: 'The components that collision_check found in the org, by metadata type.' },
}

/** The files a release needs, with the static resources that the task zips. */
const deployedFiles: Installable['files'] = async (options: { path?: string; static_resource_path?: string }, projectDir) => {
  const { static_resource_path: resources } = options
  return [...await sourceFiles(options, projectDir), ...resources === undefined ? [] : [relative(projectDir, resolve(projectDir, resources))]]
}

/** A task that deploys folders of the project. */
export abstract class DeployFolders extends OrgTask<Options> {
  /** The folders that these options deploy, in order. */
  static async folders(options: { path?: string }, projectDir: string): Promise<string[]> {
    return [await sourcePath(options, projectDir)]
  }

  protected override validate() {
    if ((toList(this.options.specified_tests).length > 0) !== (this.options.test_level === 'RunSpecifiedTests')) {
      throw new NimbaError('INVALID_OPTIONS', 'Use specified_tests and test_level RunSpecifiedTests together.')
    }
  }

  /** Deploy one folder. With collision_check, a folder with components that the org already has is left out, and they are returned. */
  protected async deployFolder(path: string, changes: readonly FileChange[]): Promise<{ components: number; id?: string; collisions: Members }> {
    const { projectDir } = this.ctx
    const { check_only: checkOnly = false, test_level: testLevel, package: settings, static_resource_path: resources, collision_check: check, rest_deploy: rest = false } = this.options
    const runTests = toList(this.options.specified_tests)
    this.logger.info(`Preparing ${relative(projectDir, path) || '.'} for ${checkOnly ? 'validation' : 'deployment'}.`)
    return withPackage(path, projectDir, async mdapiPath => {
      await changeFiles(mdapiPath, changes)
      if (resources !== undefined) await addStaticResources(mdapiPath, resolve(projectDir, resources))
      if (settings) await completeManifest(mdapiPath, this.org.connection.getApiVersion(), packageElements(settings))
      const collisions = check ? await existingComponents(this.org, await componentsOf(mdapiPath)) : {}
      if (Object.keys(collisions).length) {
        const found = Object.entries(collisions).map(([type, names]) => `${type} ${names.join(', ')}`).join('\n')
        this.logger.warn(`${relative(projectDir, path)} is not deployed, because the org already has:\n${found}`)
        return { components: 0, collisions }
      }
      const { id, numberComponentsDeployed: components } = await deployPackage(
        this.org, mdapiPath, this.logger, { checkOnly, rest, ...testLevel && { testLevel }, ...runTests.length && { runTests } })
      return { components, id, collisions }
    })
  }

  protected async changes(): Promise<FileChange[]> {
    const { namespace_inject, unmanaged, namespaced_org, namespace_strip: strip, clean_meta_xml: clean = true, transforms: spec = [] } = this.options
    return [
      injectNamespace(await usesOf(this.org, { namespace_inject, managed: unmanaged === undefined ? undefined : !unmanaged, namespaced_org })),
      ...strip ? [stripNamespace(strip)] : [],
      ...clean ? [cleanMetaXml] : [],
      ...await transforms(spec, this.org),
    ]
  }
}

export class Deploy extends DeployFolders {
  static override description = 'Deploy source to the org.'
  static override optionsSchema = optionsSchema
  static override outputs = { ...outputs, deploy_id: { type: 'string' as const, description: 'The Salesforce deployment ID, unless collision_check stopped the deployment.' } }
  static installable: Installable = { repeatable: true, kind: 'metadata', files: deployedFiles }

  async execute(): Promise<TaskResult> {
    const path = await sourcePath(this.options, this.ctx.projectDir)
    const { id, ...result } = await this.deployFolder(path, await this.changes())
    return { success: true, data: { ...result, ...id !== undefined && { deploy_id: id } } }
  }
}

export class DeployBundles extends DeployFolders {
  static override description = 'Deploy each folder inside a folder, in order of name. A project without the folder has nothing to deploy.'
  static override optionsSchema: OptionSpecs = {
    ...optionsSchema, path: { type: 'string', required: true, description: 'The folder that holds the bundles.' },
  }
  static override outputs = outputs
  /** Each bundle becomes a step, under the name of its folder. */
  static freezable: Freezable = {
    freeze: async (options, { projectDir }) => {
      const folders = await DeployBundles.folders(options, projectDir)
      return Promise.all(folders.map(async (folder): Promise<FrozenStep> => {
        const key = basename(folder)
        const path = `${options.path}/${key}`
        return { key, name: `Deploy ${path}`, kind: 'metadata', classPath: 'nimba.Deploy', options: { ...options, path }, files: await deployedFiles({ ...options, path }, projectDir) }
      }))
    },
  }

  static override async folders(options: { path?: string }, projectDir: string): Promise<string[]> {
    const parent = await sourcePath(options, projectDir)
    const entries = await exists(parent) ? await readdir(parent, { withFileTypes: true }) : []
    return entries.filter(entry => entry.isDirectory()).map(entry => join(parent, entry.name)).sort()
  }

  async execute(): Promise<TaskResult> {
    const bundles = await DeployBundles.folders(this.options, this.ctx.projectDir)
    if (!bundles.length) this.logger.info(`${this.options.path} holds no bundles.`, { summary: 'No bundles' })
    const changes = bundles.length ? await this.changes() : []
    let components = 0
    const collisions = new Map<string, Set<string>>()
    for (const bundle of bundles) {
      const result = await this.deployFolder(bundle, changes)
      components += result.components
      for (const [type, names] of Object.entries(result.collisions)) collisions.set(type, new Set([...collisions.get(type) ?? [], ...names]))
    }
    if (bundles.length > 1) {
      const summary = `${components} component${components === 1 ? '' : 's'} · ${bundles.length} bundles`
      this.logger.info(summary, { summary })
    }
    return { success: true, data: { components, collisions: Object.fromEntries([...collisions].map(([type, names]) => [type, [...names]])) } }
  }
}
