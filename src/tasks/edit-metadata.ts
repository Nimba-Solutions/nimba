import { readFile } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { deployFiles } from '../metadata/deploy-files.js'
import { inTemporaryFolder, retrieveMembers, versionFor, type ApiVersion } from '../metadata/metadata-api.js'
import { injectNamespace, usesOf, type NamespaceOptions, type NamespaceUse } from '../metadata/namespace.js'
import { decodeName, readXml, writeManifest, writeXml, type Members, type XmlNode } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

export const apiNames: OptionSpecs = { api_names: listOption('The API names of the components to change. * means all of them.', true) }
export const namespaceOptions: OptionSpecs = {
  namespace_inject: { type: ['string', 'null'], description: 'The namespace that replaces tokens such as %%%NAMESPACE%%% in the other options.' },
  managed: { type: 'boolean', description: 'Fill the tokens with the namespace. Defaults to whether the org has the package of namespace_inject.' },
  namespaced_org: { type: 'boolean', description: 'Fill the %%%NAMESPACED_ORG%%% tokens. Defaults to whether the org has the namespace of namespace_inject.' },
}
export const versionOption: OptionSpecs = {
  api_version: { type: ['string', 'number', 'null'], description: 'The API version to retrieve and deploy with. Defaults to the one of the org.' },
}
/** The version that `versionOption` asks for. */
export function editVersion(org: Org, version: ApiVersion | null | undefined): string {
  if (version && Number.isNaN(Number(version))) throw new NimbaError('INVALID_OPTIONS', `${version} is not an API version. Write it as 67.0.`)
  return versionFor(org, version || undefined)
}
/** The options of every task that extends `EditMetadata`. */
export const editOptions: OptionSpecs = { ...namespaceOptions, ...versionOption }
export const nameList = z.union([z.string(), z.array(z.string())]).transform((value: List) => toList(value))
/** YAML writes true, and the command line may write "true". */
export const flag = z.union([z.boolean(), z.enum(['true', 'false']).transform(text => text === 'true')])

/**
 * Retrieve components from the org, change their XML, and deploy the ones that changed. A subclass
 * says which components and what to change.
 */
export abstract class EditMetadata<Edit> extends OrgTask<NamespaceOptions & { api_version?: ApiVersion | null }> {
  static override outputs = { changed: { type: 'array' as const, description: 'The names of the components that changed.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  protected abstract readonly type: string
  /** The options that describe the change. */
  protected abstract readonly schema: z.ZodType<Edit>
  protected abstract names(edit: Edit): string[] | Promise<string[]>
  protected abstract change(component: XmlNode, name: string, edit: Edit): void

  /** Components to retrieve along with the changed ones, because Salesforce leaves out of a profile what the request does not name. */
  protected async related(_edit: Edit): Promise<Members> { return {} }
  protected async deployed(_edit: Edit): Promise<void> {}

  async execute(): Promise<TaskResult> {
    const { ComponentSet } = await import('@salesforce/source-deploy-retrieve')
    const version = this.version()
    const edit = await this.edit()
    const names = [...new Set(await this.names(edit))]
    const changes = await inTemporaryFolder(async folder => {
      const { folder: source, missing } = await retrieveMembers(this.org, { ...await this.related(edit), [this.type]: names }, folder, version)
      const components = ComponentSet.fromSource(source).getSourceComponents().toArray().filter(({ type }) => type.name === this.type)
      const returned = new Set(components.map(({ fullName }) => decodeName(fullName)))
      const lost = names.filter(name => name !== '*' && !returned.has(decodeName(name)))
      if (lost.length) throw new NimbaError('RETRIEVE_FAILED', [`Salesforce did not return the ${this.type} ${lost.join(', ')}.`, ...missing].join('\n'))
      return Promise.all(components.map(async ({ fullName, xml }) => {
        if (!xml) throw new NimbaError('RETRIEVE_FAILED', `Salesforce returned no metadata for ${this.type} ${fullName}.`)
        const component = readXml(await readFile(xml, 'utf8'), this.type)
        const before = writeXml(this.type, component)
        this.change(component, decodeName(fullName), edit)
        const content = writeXml(this.type, component)
        return content === before ? [] : [{ fullName, file: relative(source, xml).replaceAll(sep, '/'), content }]
      }))
    })
    const written = changes.flat()
    if (written.length) {
      const manifest = writeManifest({ [this.type]: written.map(({ fullName }) => fullName) }, version)
      await deployFiles(this.org, [['package.xml', manifest], ...written.map(({ file, content }) => [file, content] as const)], this.logger)
    }
    await this.deployed(edit)
    const changed = written.map(({ fullName }) => decodeName(fullName))
    const summary = changed.length === 1 ? `${changed[0]} updated` : changed.length ? `${changed.length} updated` : 'No changes'
    this.logger.info(changed.length ? `Changed ${this.type} ${changed.join(', ')}.` : 'The org already has these changes.', { summary })
    return { success: true, data: { changed } }
  }

  /** Retrieve and deploy must agree, because Salesforce reads the same XML differently in another version. */
  protected version(): string {
    return editVersion(this.org, this.options.api_version)
  }

  /** Fill in the namespace tokens of a text. */
  protected async fill(text: string): Promise<string> {
    const { namespace_inject, managed, namespaced_org } = this.options
    this.use ??= await usesOf(this.org, { namespace_inject, managed, namespaced_org })
    return injectNamespace(this.use)('', text).content
  }

  private use?: NamespaceUse

  /** The options with namespace tokens filled in. */
  private async edit(): Promise<Edit> {
    const { namespace_inject: _namespace, managed: _managed, namespaced_org: _org, api_version: _version, ...options } = this.options
    const parsed = this.schema.safeParse(JSON.parse(await this.fill(JSON.stringify(options))))
    if (!parsed.success) throw new NimbaError('INVALID_OPTIONS', z.prettifyError(parsed.error))
    return parsed.data
  }
}
