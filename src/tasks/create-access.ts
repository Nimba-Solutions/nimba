import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import { quote } from '../salesforce/soql.js'
import { AssignPermissionSets } from './assign-permissions.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

abstract class CreateAccess<Options> extends OrgTask<Options> {
  static installable: Installable = { files: noFiles, repeatable: false }

  protected async create(object: string, record: Record<string, unknown>): Promise<string> {
    const result = await this.org.connection.sobject(object).create(record)
    if (!result.success) throw new NimbaError('INSERT_FAILED', result.errors.map(error => error.message).join(' '))
    this.logger.info(`Created ${object} ${record.Name} (${result.id}).`)
    return result.id
  }
}

export class CreatePermissionSet extends CreateAccess<{ api_name: string; label?: string; user_permissions: List }> {
  static override description = 'Create a permission set with user permissions, and assign it to the running user.'
  static override optionsSchema: OptionSpecs = {
    api_name: { type: 'string', required: true, description: 'The API name of the permission set.' },
    label: { type: 'string', description: 'The label of the permission set. Defaults to its API name.' },
    user_permissions: listOption('The user permissions to give, as fields of PermissionSet such as PermissionsBulkApiHardDelete.', true),
  }
  static override outputs = { permission_set_id: { type: 'string' as const, description: 'The ID of the permission set.' } }

  async execute(): Promise<TaskResult> {
    const { api_name: name, label = name, user_permissions: permissions } = this.options
    const id = await this.create('PermissionSet', { Name: name, Label: label, ...Object.fromEntries(toList(permissions).map(permission => [permission, true])) })
    const assigned = await new AssignPermissionSets(this.ctx, { api_names: name }).run()
    if (!assigned.success) {
      throw new NimbaError('ASSIGNMENT_FAILED', `The permission set ${name} (${id}) was created, but not assigned. ${assigned.error?.message}`, { cause: assigned.error })
    }
    return { success: true, data: { permission_set_id: id } }
  }
}

export class CreateBlankProfile extends CreateAccess<{ name: string; description?: string; license?: string; license_id?: string }> {
  static override description = 'Create a profile that gives no access.'
  static override optionsSchema: OptionSpecs = {
    name: { type: 'string', required: true, description: 'The name of the profile.' },
    description: { type: 'string', description: 'The description of the profile.' },
    license: { type: 'string', default: 'Salesforce', description: 'The name of the user license of the profile.' },
    license_id: { type: 'string', description: 'The ID of the user license, instead of its name.' },
  }
  static override outputs = { profile_id: { type: 'string' as const, description: 'The ID of the profile.' } }

  async execute(): Promise<TaskResult> {
    const { name, description = '', license = 'Salesforce', license_id: licenseId = await this.licenseId(license) } = this.options
    return { success: true, data: { profile_id: await this.create('Profile', { Name: name, Description: description, UserLicenseId: licenseId }) } }
  }

  private async licenseId(name: string): Promise<string> {
    const [license] = await this.org.query<{ Id: string }>(`SELECT Id FROM UserLicense WHERE Name = ${quote(name)}`)
    if (!license) throw new NimbaError('LICENSE_NOT_FOUND', `The org has no user license ${name}.`)
    return license.Id
  }
}
