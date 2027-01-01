import { join, relative, resolve } from 'node:path'
import { resolveReferences, type OptionSpecs, type OutputSpecs, type TaskConstructor, type TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { datasetFile } from '../datasets/files.js'
import { checkMapping } from '../datasets/load-plan.js'
import { readMapping } from '../datasets/mapping.js'
import { namespaceOption, type Namespace } from '../datasets/org-names.js'
import { NimbaError } from '../errors.js'
import { componentsOf, existingComponents } from '../metadata/existing-components.js'
import { exists, withPackage } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import { installedPackages } from '../packages/versions.js'
import { runningUserId } from '../salesforce/running-user.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { DeployFolders } from './deploy.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

/** A task that answers a question about the org and changes nothing. A condition calls it, as in `not tasks.check_chatter_enabled()`. */
export abstract class OrgCheck<Options = object> extends OrgTask<Options> {
  static override outputs: OutputSpecs = { result: { type: ['boolean', 'array', 'object'], description: 'The answer.' } }

  protected abstract answer(): Promise<unknown>

  async execute(): Promise<TaskResult> {
    return { success: true, data: { result: await this.answer() } }
  }

  /** One field of every record a query matches. */
  protected async names(field: string, from: string): Promise<string[]> {
    return (await this.org.query<Record<string, string>>(`SELECT ${field} FROM ${from}`)).map(row => row[field]!)
  }

  protected userId(): Promise<string> { return runningUserId(this.org) }
}

export const isOrgCheck = (task: TaskConstructor): boolean => task.prototype instanceof OrgCheck

export class CheckMyDomainActive extends OrgCheck {
  static override description = 'Whether My Domain is on.'
  protected async answer() { return /\.my\.|\.cloudforce\.com/.test(this.org.connection.instanceUrl) }
}

export class CheckSettingsValue extends OrgCheck<{ settings_type: string; settings_field: string; value: unknown; treat_missing_as_failure?: boolean }> {
  static override description = 'Whether a setting of the org has a value.'
  static override optionsSchema: OptionSpecs = {
    settings_type: { type: 'string', required: true, pattern: '^\\w+$', description: 'The API name of the settings, such as ChatterSettings.' },
    settings_field: { type: 'string', required: true, pattern: '^\\w+$', description: 'The API name of the field.' },
    value: { type: ['string', 'number', 'boolean'], required: true, description: 'The value to look for.' },
    treat_missing_as_failure: { type: 'boolean', default: false, description: 'Answer false, instead of failing, when the org has no such setting.' },
  }

  protected async answer() {
    const { settings_type: type, settings_field: field, value, treat_missing_as_failure } = this.options
    const rows = await this.org.query(`SELECT ${field} FROM ${type}`, { tooling: true }).catch((error: unknown) => {
      if (treat_missing_as_failure && isUnknownName(error)) return []
      throw error
    })
    const found = rows[0]?.[field]
    if (found === undefined) return false
    return typeof found === 'boolean' ? found === /^(true|yes|1)$/i.test(String(value)) : typeof found === 'number' ? found === Number(value) : found === value
  }
}

/** Salesforce's answer to a query that names an object or a field the org does not have. */
const isUnknownName = (error: unknown) => error instanceof Error && ['INVALID_TYPE', 'INVALID_FIELD'].some(code => error.name === code || 'errorCode' in error && error.errorCode === code)

export class CheckSObjectsAvailable extends OrgCheck {
  static override description = 'The names of all the objects in the org.'
  protected async answer() { return (await this.org.connection.describeGlobal()).sobjects.map(({ name }) => name) }
}

const Permissions = z.record(z.string(), z.record(z.string(), z.boolean()))

export class CheckSObjectPermissions extends OrgCheck<{ permissions: z.infer<typeof Permissions> }> {
  static override description = 'Whether the user can do what the options say with some objects.'
  static override optionsSchema: OptionSpecs = {
    permissions: { type: 'object', required: true, description: 'For each object, what to expect of it, as in { Account: { createable: true } }.' },
  }

  protected async answer() {
    const wanted = Permissions.parse(this.options.permissions)
    const objects = new Map((await this.org.connection.describeGlobal()).sobjects.map(object => [object.name, new Map<string, unknown>(Object.entries(object))]))
    return Object.entries(wanted).every(([name, permissions]) =>
      Object.entries(permissions).every(([permission, expected]) => objects.get(name)?.get(permission) === expected))
  }
}

const Defaults = z.array(z.object({ api_name: z.string(), internal_sharing_model: z.string().optional(), external_sharing_model: z.string().optional() })
  .refine(row => row.internal_sharing_model ?? row.external_sharing_model, 'Give each object an internal_sharing_model or an external_sharing_model.'))

export class CheckOrgWideDefaults extends OrgCheck<{ org_wide_defaults: z.infer<typeof Defaults> }> {
  static override description = 'Whether objects have the sharing defaults that the options say.'
  static override optionsSchema: OptionSpecs = {
    org_wide_defaults: { type: 'array', required: true, description: 'Objects, each with an api_name and an internal_sharing_model, an external_sharing_model or both.' },
  }

  protected async answer() {
    const wanted = Defaults.parse(this.options.org_wide_defaults)
    const rows = await this.org.query<{ QualifiedApiName: string; InternalSharingModel: string; ExternalSharingModel: string }>(
      `SELECT QualifiedApiName, InternalSharingModel, ExternalSharingModel FROM EntityDefinition WHERE QualifiedApiName IN (${quoteAll(wanted.map(row => row.api_name))})`)
    return wanted.every(({ api_name, internal_sharing_model: internal, external_sharing_model: external }) => {
      const row = rows.find(({ QualifiedApiName }) => QualifiedApiName === api_name)
      return row !== undefined && (!internal || row.InternalSharingModel === internal) && (!external || row.ExternalSharingModel === external)
    })
  }
}

export class GetRecordTypes extends OrgCheck {
  static override description = 'The names of the record types in the org, by object.'
  protected async answer() {
    const types: Record<string, string[]> = {}
    for (const { SobjectType: object, DeveloperName: name } of await this.org.query<{ SobjectType: string; DeveloperName: string }>('SELECT SobjectType, DeveloperName FROM RecordType')) {
      (types[object] ??= []).push(name)
    }
    return types
  }
}

type License = { Id: string; LicenseDefinitionKey: string; TotalLicenses: number; UsedLicenses: number }
const licenses = "SELECT Id, LicenseDefinitionKey, TotalLicenses, UsedLicenses FROM UserLicense WHERE Status = 'Active'"
const isFree = ({ TotalLicenses, UsedLicenses }: License) => TotalLicenses > UsedLicenses

export class GetAvailableLicenses extends OrgCheck {
  static override description = 'The keys of the user licenses in the org.'
  protected async answer() { return (await this.org.query<License>(licenses)).map(license => license.LicenseDefinitionKey) }
}

export class GetAssignableLicenses extends OrgCheck {
  static override description = 'The keys of the user licenses that the org has left.'
  protected async answer() { return (await this.org.query<License>(licenses)).filter(isFree).map(license => license.LicenseDefinitionKey) }
}

export class GetAvailablePermissionSetLicenses extends OrgCheck {
  static override description = 'The keys of the permission set licenses in the org.'
  protected answer() { return this.names('PermissionSetLicenseKey', "PermissionSetLicense WHERE Status = 'Active'") }
}

export class GetAssignedPermissionSetLicenses extends OrgCheck {
  static override description = 'The names of the permission set licenses that the user has.'
  protected async answer() {
    const rows = await this.org.query<{ PermissionSetLicense: { DeveloperName: string } }>(
      `SELECT PermissionSetLicense.DeveloperName FROM PermissionSetLicenseAssign WHERE AssigneeId = ${quote(await this.userId())}`)
    return rows.map(row => row.PermissionSetLicense.DeveloperName)
  }
}

export class GetAvailablePermissionSets extends OrgCheck {
  static override description = 'The names of the permission sets in the org.'
  protected answer() { return this.names('Name', 'PermissionSet') }
}

export class GetAssignablePermissionSets extends OrgCheck {
  static override description = 'The names of the permission sets whose user license the org has left.'
  protected async answer() {
    const free = new Set((await this.org.query<License>(licenses)).filter(isFree).map(license => license.Id))
    const sets = await this.org.query<{ Name: string; LicenseId: string | null }>('SELECT Name, LicenseId FROM PermissionSet')
    return sets.filter(({ LicenseId }) => !LicenseId || free.has(LicenseId)).map(({ Name }) => Name)
  }
}

export class GetAssignedPermissionSets extends OrgCheck {
  static override description = 'The names of the permission sets that the user has, also through a group.'
  protected async answer() {
    const assigned = await this.org.query<{ PermissionSet: { Name: string }; PermissionSetGroupId: string | null }>(
      `SELECT PermissionSet.Name, PermissionSetGroupId FROM PermissionSetAssignment WHERE AssigneeId = ${quote(await this.userId())}`)
    const groups = assigned.flatMap(({ PermissionSetGroupId: group }) => group ?? [])
    const inGroups = groups.length ? await this.org.query<{ PermissionSet: { Name: string } | null }>(
      `SELECT PermissionSet.Name FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${quoteAll(groups)})`) : []
    return [...new Set([...assigned, ...inGroups].flatMap(({ PermissionSet: set }) => set?.Name ?? []))]
  }
}

export class GetInstalledPackages extends OrgCheck {
  static override description = 'The versions of the managed packages in the org, by namespace.'
  protected async answer() {
    return Object.fromEntries((await installedPackages(this.org)).flatMap(({ namespace, major, minor, patch, build, beta }) =>
      namespace ? [[namespace, `${major}.${minor}${patch ? `.${patch}` : ''}${beta ? ` (Beta ${build})` : ''}`]] : []))
  }
}

export class CheckDatasetLoad extends OrgCheck<{ dataset?: string; namespace_inject?: Namespace }> {
  static override description = 'Whether the org has every object and field that the mapping of a dataset needs, and lets the user write them.'
  static override optionsSchema: OptionSpecs = {
    dataset: { type: 'string', default: 'default', description: 'The dataset to check, a folder inside datasets.' },
    namespace_inject: namespaceOption,
  }
  static installable: Installable = { files: async ({ dataset }) => [datasetFile(String(dataset ?? 'default'), 'mapping.yml')], repeatable: true }

  protected async answer() {
    const { dataset = 'default', namespace_inject } = this.options
    const problems = await checkMapping(this.org, readMapping(resolve(this.ctx.projectDir, datasetFile(dataset, 'mapping.yml'))), { namespace: namespace_inject })
    for (const problem of problems) this.logger.error(problem)
    return problems.length === 0
  }
}

export class CheckComponents extends OrgCheck<{ paths?: List; name?: string }> {
  static override description = 'The components in some folders, or in the folders that a flow deploys, that the org already has, by metadata type.'
  static override optionsSchema: OptionSpecs = {
    paths: listOption('The folders to look for in the org. Use either paths or name.'),
    name: { type: 'string', description: 'The flow whose deployed folders to look for in the org.' },
  }
  static installable: Installable = {
    repeatable: true,
    pin: async options => {
      if (options.name) throw new NimbaError('NOT_PUBLISHABLE', 'check_components cannot use name in a release, because an install has no flows. Set paths instead.')
      return options
    },
    files: async ({ paths }, projectDir) => [...toList(paths as List), ...await exists(join(projectDir, '.forceignore')) ? ['.forceignore'] : []],
  }

  protected override validate() {
    if (!toList(this.options.paths).length === !this.options.name) throw new NimbaError('INVALID_OPTIONS', 'Set either paths or name to say what to look for.')
  }

  protected async answer() {
    const { projectDir } = this.ctx
    const { paths, name } = this.options
    const folders = name ? await this.deployedBy(name) : toList(paths).map(path => resolve(projectDir, path))
    if (!folders.length) {
      this.logger.warn(`The flow ${name} deploys no folder of this project.`)
      return {}
    }
    const wanted = new Map<string, Set<string>>()
    for (const folder of folders) {
      const found = await withPackage(folder, projectDir, componentsOf)
      for (const [type, names] of Object.entries(found)) wanted.set(type, new Set([...wanted.get(type) ?? [], ...names]))
    }
    // Folders with nothing but settings have nothing to look for, because every org has all of its settings.
    if (![...wanted.keys()].some(type => type !== 'Settings')) throw new NimbaError('INVALID_OPTIONS', 'Set paths to folders that hold components.')
    const members = Object.fromEntries([...wanted].map(([type, names]) => [type, [...names]]))
    const existing = await existingComponents(this.org, members)
    for (const [type, names] of Object.entries(existing)) this.logger.info(`The org already has ${type} ${names.join(', ')}.`)
    return existing
  }

  /** The folders that the deploy steps of a flow deploy, as far as the project has them. */
  private async deployedBy(flow: string): Promise<string[]> {
    const { tasksOf, registry, projectDir, taskReferenceContext = { steps: [] } } = this.ctx
    if (!tasksOf || !registry) throw new NimbaError('FLOW_NOT_FOUND', 'There are no flows here to look up. Set paths instead of name.')
    const folders: string[] = []
    for (const { classPath, options } of await tasksOf(flow)) {
      const Task = await registry.resolve(classPath)
      if (!isDeploy(Task)) continue
      const { path } = resolveReferences({ path: options.path }, taskReferenceContext) as { path?: string }
      for (const folder of await Task.folders({ path }, projectDir)) {
        if (await exists(folder)) folders.push(folder)
        else this.logger.info(`Passing over ${relative(projectDir, folder)}, which the project does not have.`)
      }
    }
    return [...new Set(folders)]
  }
}

const isDeploy = (task: TaskConstructor): task is TaskConstructor & typeof DeployFolders => task.prototype instanceof DeployFolders