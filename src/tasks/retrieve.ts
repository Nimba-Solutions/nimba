import { cp, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder, listComponents, retrieveMembers, retrievePackage, type ApiVersion } from '../metadata/metadata-api.js'
import { stripNamespace, tokenizeNamespace } from '../metadata/namespace.js'
import { changeFiles } from '../metadata/source.js'
import { readManifest, readXml, texts } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import { OrgTask } from './task.js'

type Options = { path: string; api_version?: ApiVersion; namespace_tokenize?: string | null; namespace_strip?: string | null }

/** Retrieve components into a metadata-format folder of the project. A subclass says which ones. */
abstract class Retrieve<Own> extends OrgTask<Options & Own> {
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The folder to write, in the metadata format. Files with the same names are replaced, and the others stay.' },
    api_version: { type: ['string', 'number'], description: 'The API version to retrieve with. Defaults to the one of the org.' },
    namespace_tokenize: { type: ['string', 'null'], description: 'A namespace to replace with tokens such as %%%NAMESPACE%%% in the files and their names.' },
    namespace_strip: { type: ['string', 'null'], description: 'A namespace to remove from the files and their names.' },
    namespaced_org: { type: 'boolean', description: 'Accepted for older CumulusCI projects. A retrieve does not use it.' },
  }
  static override outputs = { not_retrieved: { type: 'array' as const, description: "Salesforce's reason for each component it did not return." } }

  /** Retrieve into `output`, and return the folder there that holds the files. */
  protected abstract retrieve(output: string): ReturnType<typeof retrievePackage>

  async execute(): Promise<TaskResult> {
    const { path, namespace_tokenize: tokenize, namespace_strip: strip } = this.options
    return inTemporaryFolder(async directory => {
      const { folder, missing } = await this.retrieve(directory)
      await changeFiles(folder, [...tokenize ? [tokenizeNamespace(tokenize)] : [], ...strip ? [stripNamespace(strip)] : []])
      await cp(folder, resolve(this.ctx.projectDir, path), { recursive: true })
      if (missing.length) this.logger.warn(`Salesforce did not return everything:\n${missing.join('\n')}`)
      this.logger.info(`Retrieved into ${path}.`)
      return { success: true, data: { not_retrieved: missing } }
    })
  }
}

export class RetrievePackaged extends Retrieve<{ package: string }> {
  static override description = 'Retrieve everything in a package of the org.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema, package: { type: 'string', required: true, description: 'The name of the package in the org.' },
  }

  protected retrieve(output: string) {
    return retrievePackage(this.org, this.options.package, output, this.options.api_version)
  }
}

export class RetrieveUnpackaged extends Retrieve<{ package_xml: string }> {
  static override description = 'Retrieve what a package.xml file lists.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema,
    api_version: { type: ['string', 'number'], description: 'The API version to retrieve with. Defaults to the one in the package.xml file, or else of the org.' },
    package_xml: { type: 'string', required: true, description: 'The package.xml file.' },
  }

  protected async retrieve(output: string) {
    const text = await readFile(resolve(this.ctx.projectDir, this.options.package_xml), 'utf8')
    return retrieveMembers(this.org, readManifest(text), output, this.options.api_version ?? texts(readXml(text, 'Package'), 'version')[0])
  }
}

export class RetrieveReportsAndDashboards extends Retrieve<{ report_folders?: List; dashboard_folders?: List }> {
  static override description = 'Retrieve the reports and dashboards in some folders of the org.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema,
    report_folders: listOption('The API names of report folders.'),
    dashboard_folders: listOption('The API names of dashboard folders.'),
  }

  protected override validate() {
    if (!toList(this.options.report_folders).length && !toList(this.options.dashboard_folders).length) {
      throw new NimbaError('INVALID_OPTIONS', 'Set report_folders, dashboard_folders or both.')
    }
  }

  protected async retrieve(output: string) {
    const { report_folders, dashboard_folders, api_version: version } = this.options
    const folders = Object.entries({ Report: toList(report_folders), Dashboard: toList(dashboard_folders) }).filter(([, names]) => names.length)
    const found = await listComponents(this.org, folders.flatMap(([type, names]) => names.map(folder => ({ type, folder }))), version)
    const members = folders.map(([type, names]) => [type, [...names, ...found.filter(component => component.type === type).map(({ name }) => name)]])
    return retrieveMembers(this.org, Object.fromEntries(members), output, version)
  }
}
