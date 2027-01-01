import { resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import type { SfProject } from '@salesforce/core'
import type { RetrieveResult } from '@salesforce/source-deploy-retrieve'
import type { SourceTracking } from '@salesforce/source-tracking'
import { NimbaError } from '../errors.js'
import { versionFor, type ApiVersion } from '../metadata/metadata-api.js'
import { retrieveIntoFolder, retrieveSource } from '../metadata/retrieve-folder.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { quoteAll } from '../salesforce/soql.js'
import { OrgTask } from './task.js'

type Change = { type: string; name: string }

export type Filter = { include?: List; types?: List; exclude?: List; ignore?: List }
export const filterOptions: OptionSpecs = {
  include: listOption('Regular expressions. Only a component whose "Type: Name" matches one is included.'),
  exclude: listOption('Regular expressions. A component whose "Type: Name" matches one is left out.'),
  ignore: listOption('More regular expressions for components to leave out, whatever exclude says. The built-in tasks read them from project.source.ignore in nimba.yml.'),
}

/** Whether a component passes the regular expressions in `filterOptions`, or has one of the types. */
export function filter({ include, types, exclude, ignore }: Filter): (component: Change) => boolean {
  const wanted = [...toList(include), ...toList(types).map(type => `^${type}:`)].map(text => new RegExp(text))
  const unwanted = [...toList(exclude), ...toList(ignore)].map(text => new RegExp(text))
  return ({ type, name }) => {
    const matches = (pattern: RegExp) => pattern.test(`${type}: ${name}`)
    return (!wanted.length || wanted.some(matches)) && !unwanted.some(matches)
  }
}

export type RetrieveInto = { path?: string; output_dir?: string; namespace_tokenize?: string | null; api_version?: ApiVersion; retrieve_complete_profile?: boolean }
export const retrieveOptions: OptionSpecs = {
  path: { type: 'string', description: 'A folder to retrieve into, in the format it has. A new folder gets the metadata format. Defaults to the package directories in sfdx-project.json.' },
  namespace_tokenize: { type: ['string', 'null'], description: 'A namespace to replace with tokens such as %%%NAMESPACE%%% in the files. Needs path.' },
  api_version: { type: ['string', 'number'], description: 'The API version to retrieve with. Defaults to the one of the org.' },
}

const optionsSchema: OptionSpecs = { ...filterOptions, types: listOption('Metadata types to include.') }
const outputs = { changes: { type: 'array' as const, description: 'The type and name of each changed component.' } }

abstract class SourceChanges<Options = object> extends OrgTask<Options & Filter> {
  protected async tracking(): Promise<{ tracking: SourceTracking; project: SfProject }> {
    if (this.org.identity.kind === 'production') throw new NimbaError('NO_SOURCE_TRACKING', 'A production org does not track changes.')
    const [{ Org: SalesforceOrg, SfProject }, { SourceTracking }] = await Promise.all([import('@salesforce/core'), import('@salesforce/source-tracking')])
    const project = await SfProject.resolve(this.ctx.projectDir)
    const org = await SalesforceOrg.create({ connection: this.org.connection })
    return { tracking: await SourceTracking.create({ org, project }), project }
  }

  /** What changed in the org since the last retrieve or deploy that this project tracked. */
  protected async changes(tracking: SourceTracking): Promise<Change[]> {
    const all = await tracking.getChanges({ origin: 'remote', state: 'nondelete', format: 'ChangeResult' })
    // Salesforce lists a Lightning component once for each of its files too.
    const unique = new Map(all.flatMap(({ type, name }) => type && name ? [[`${type}: ${name}`, { type, name }]] : []))
    const changes = [...unique.values()].filter(filter(this.options))
    this.logger.info(changes.length ? changes.map(({ type, name }) => `${type}: ${name}`).join('\n') : 'The org has no matching changes.')
    return changes
  }
}

export class ListChanges extends SourceChanges<{ snapshot?: boolean }> {
  static override description = 'List the components that changed in a scratch org or a sandbox with source tracking.'
  static override optionsSchema: OptionSpecs = {
    ...optionsSchema, snapshot: { type: 'boolean', default: false, description: 'Stop listing these components until they change again. Nothing is retrieved.' },
  }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    const { tracking } = await this.tracking()
    const changes = await this.changes(tracking)
    if (this.options.snapshot) await this.markRetrieved(tracking, changes)
    return { success: true, data: { changes } }
  }

  private async markRetrieved(tracking: SourceTracking, changes: Change[]) {
    const { ComponentStatus } = await import('@salesforce/source-deploy-retrieve')
    const types = Object.keys(bundleFiles).filter(type => changes.some(change => change.type === type))
    const files = types.length ? await this.org.query<{ MemberType: string; MemberName: string }>(
      `SELECT MemberType, MemberName FROM SourceMember WHERE MemberType IN (${quoteAll(types.map(type => bundleFiles[type]!))})`, { tooling: true }) : []
    await tracking.updateRemoteTracking(changes.flatMap(({ type, name }) => {
      const inBundle = files.filter(({ MemberType, MemberName }) => MemberType === bundleFiles[type] && MemberName.startsWith(`${name}/`))
      return [undefined, ...inBundle.map(({ MemberName }) => MemberName)].map(filePath => ({ type, fullName: name, state: ComponentStatus.Unchanged, filePath }))
    }), true)
  }
}

/** Salesforce tracks each file of these bundles by itself too, under another type. */
const bundleFiles: Record<string, string> = { AuraDefinitionBundle: 'AuraDefinition', LightningComponentBundle: 'LightningComponentResource' }

export class RetrieveChanges extends SourceChanges<RetrieveInto & { snapshot?: boolean }> {
  static override description = 'Retrieve the components that changed in the org into the project.'
  static override optionsSchema: OptionSpecs = {
    ...optionsSchema,
    ...retrieveOptions,
    output_dir: { type: 'string', description: 'A folder to retrieve into in source format, in place of path. The package directories stay as they are.' },
    retrieve_complete_profile: { type: 'boolean', default: false, description: 'Retrieve a changed profile with all its access. Otherwise it has only its access to the other changed components.' },
    snapshot: { type: 'boolean', default: true, description: 'Stop listing the retrieved components as changed.' },
  }
  static override outputs = {
    ...outputs, not_retrieved: { type: 'array' as const, description: "Salesforce's reason for each component it did not return." },
  }

  async execute(): Promise<TaskResult> {
    const { tracking, project } = await this.tracking()
    const changes = await this.changes(tracking)
    if (!changes.length) return { success: true, data: { changes, not_retrieved: [] } }
    const { ComponentStatus } = await import('@salesforce/source-deploy-retrieve')
    const { path, output_dir: output = path, snapshot = true } = this.options
    const missing = await retrieveInto({ org: this.org, project, projectDir: this.ctx.projectDir }, changes, this.options, async result => {
      if (!snapshot) return
      if (output === undefined) await tracking.updateTrackingFromRetrieve(result)
      // The files are temporary, so only the org's side of the tracking can learn about them.
      else await tracking.updateRemoteTracking(result.getFileResponses().filter(({ state }) => state !== ComponentStatus.Failed), true)
    })
    // Tracking keeps listing some components after they are deleted, so a missing one does not stop the rest.
    if (missing.length) this.logger.warn(`Salesforce did not return everything:\n${missing.join('\n')}`)
    return { success: true, data: { changes, not_retrieved: missing } }
  }
}

/**
 * Retrieve components into the folder that the options name, or else into the package directories of the project.
 * `written` runs after that. Returns Salesforce's reason for each component it left out.
 */
export async function retrieveInto(
  { org, project, projectDir }: { org: Org; project: SfProject; projectDir: string }, wanted: Change[],
  { path, output_dir: output, namespace_tokenize: namespace, api_version, retrieve_complete_profile: wholeProfiles }: RetrieveInto, written: (result: RetrieveResult) => Promise<void> = async () => {},
): Promise<string[]> {
  const { ComponentSet } = await import('@salesforce/source-deploy-retrieve')
  const components = new ComponentSet(wanted.map(({ type, name }) => ({ type, fullName: name })))
  components.sourceApiVersion = versionFor(org, api_version)
  const folder = output ?? path
  if (folder !== undefined) {
    return retrieveIntoFolder({ org, project, components, namespace, folder: resolve(projectDir, folder), asSource: output !== undefined, wholeProfiles }, written)
  }
  if (namespace) throw new NimbaError('INVALID_OPTIONS', 'Set path to use namespace_tokenize.')
  // Components the project already has are updated where they are, and new ones go to the default package directory.
  const folders = project.getUniquePackageDirectories().map(({ fullPath }) => fullPath)
  const { result, missing } = await retrieveSource(org, components, folders, project.getDefaultPackage().fullPath, wholeProfiles)
  await written(result)
  return missing
}

export class SnapshotChanges extends SourceChanges {
  static override description = 'Treat everything in a scratch org as retrieved, so that only later changes are listed.'

  async execute(): Promise<TaskResult> {
    if (this.org.identity.kind !== 'scratch') {
      this.logger.info('Skipped the snapshot because this is not a scratch org.', { summary: 'No snapshot' })
      return { success: true }
    }
    const { tracking } = await this.tracking()
    const changes = await tracking.getChanges({ origin: 'remote', state: 'nondelete', format: 'ChangeResult' })
    if (!changes.length) {
      this.logger.info('Salesforce reported no new or modified components. Waiting 5 seconds for source tracking to catch up.')
      await pause(5000, undefined, { signal: this.ctx.signal })
    }
    const members = await tracking.resetRemoteTracking()
    const unit = members === 1 ? 'member' : 'members'
    this.logger.info(`Saved a snapshot of ${members} source ${unit}.`, { summary: `${members} ${unit}` })
    return { success: true }
  }
}
