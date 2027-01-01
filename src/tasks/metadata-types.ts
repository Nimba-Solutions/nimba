import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { untrackedTypes } from '../metadata/coverage.js'
import { listComponents, metadataTypes, versionFor, type ApiVersion, type ListedComponent } from '../metadata/metadata-api.js'
import { readManifest } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { OrgCheck } from './checks.js'
import { ProjectFiles } from './project-files.js'
import { filter, filterOptions, retrieveInto, retrieveOptions, type Filter, type RetrieveInto } from './source-changes.js'
import { OrgTask } from './task.js'

const versionOption: OptionSpecs = { api_version: { type: ['string', 'number'], description: 'The API version to ask about. Defaults to the one of the org.' } }

export class DescribeMetadataTypes extends OrgCheck<{ api_version?: ApiVersion }> {
  static override description = 'The metadata types that the org has.'
  static override optionsSchema = versionOption
  protected answer() { return metadataTypes(this.org, this.options.api_version) }
}

export class ListMetadataTypes extends ProjectFiles<{ package_xml?: string }> {
  static override description = 'List the metadata types in a package.xml file.'
  static override optionsSchema: OptionSpecs = { package_xml: { type: 'string', default: 'src/package.xml', description: 'The package.xml file.' } }
  static override outputs = { types: { type: 'array' as const, description: 'The names of the types.' } }

  async execute(): Promise<TaskResult> {
    const { package_xml: manifest = 'src/package.xml' } = this.options
    const types = Object.keys(readManifest(await readFile(resolve(this.ctx.projectDir, manifest), 'utf8')))
    this.logger.info(types.join('\n') || `${manifest} lists no types.`)
    return { success: true, data: { types } }
  }
}

/** The types that the org has and that source tracking leaves out. */
async function untrackedTypesOf(org: Org, version?: ApiVersion): Promise<string[]> {
  const [untracked, supported] = await Promise.all([untrackedTypes(versionFor(org, version)), metadataTypes(org, version)])
  return supported.filter(type => untracked.includes(type))
}

export class ListUntrackedTypes extends OrgCheck<{ api_version?: ApiVersion }> {
  static override description = 'The metadata types of the org whose changes source tracking does not show.'
  static override optionsSchema = versionOption
  protected answer() { return untrackedTypesOf(this.org, this.options.api_version) }
}

type UntrackedOptions = { metadata_types?: List; api_version?: ApiVersion }
const typesOption: OptionSpecs = { metadata_types: listOption('The metadata types to list. Defaults to every type that source tracking leaves out.') }
const outputs = { components: { type: 'array' as const, description: 'The type and name of each component, and who changed it last and when.' } }

abstract class UntrackedComponents<Own = object> extends OrgTask<UntrackedOptions & Own> {
  protected async components(passes: (component: ListedComponent) => boolean = () => true): Promise<ListedComponent[]> {
    const { metadata_types, api_version: version } = this.options
    const types = metadata_types === undefined ? await untrackedTypesOf(this.org, version) : toList(metadata_types)
    const components = (await listComponents(this.org, types.map(type => ({ type })), version)).filter(passes)
    this.logger.info([`Found ${components.length} component(s).`, ...components.map(({ type, name }) => `${type}: ${name}`)].join('\n'))
    return components
  }
}

export class ListUntrackedComponents extends UntrackedComponents {
  static override description = 'List the components in the org whose changes source tracking does not show.'
  static override optionsSchema: OptionSpecs = { ...versionOption, ...typesOption }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    return { success: true, data: { components: await this.components() } }
  }
}

export class RetrieveUntrackedComponents extends UntrackedComponents<RetrieveInto & Omit<Filter, 'types'>> {
  static override description = 'Retrieve the components whose changes source tracking does not show into the project.'
  static override optionsSchema: OptionSpecs = { ...typesOption, ...filterOptions, ...retrieveOptions }
  static override outputs = { ...outputs, not_retrieved: { type: 'array' as const, description: "Salesforce's reason for each component it did not return." } }

  async execute(): Promise<TaskResult> {
    const { SfProject } = await import('@salesforce/core')
    const { projectDir } = this.ctx
    const project = await SfProject.resolve(projectDir)
    const components = await this.components(filter(this.options))
    const missing = components.length ? await retrieveInto({ org: this.org, project, projectDir }, components, this.options) : []
    if (missing.length) this.logger.warn(`Salesforce did not return everything:\n${missing.join('\n')}`)
    return { success: true, data: { components, not_retrieved: missing } }
  }
}
