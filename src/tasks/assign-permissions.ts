import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Kind = {
  label: string
  object: string
  /** Fields a name may match. */
  names: readonly string[]
  /** Whether the object carries NamespacePrefix, so `ns__Name` names one from a package. */
  namespaced: boolean
  assignment: string
  lookup: string
}
type Permission = { Id: string; NamespacePrefix?: string | null; [field: string]: unknown }
type User = { Id: string; Username: string }

/** Assign what `api_names` names to each user who does not hold it yet. */
abstract class AssignPermissions extends OrgTask<{ api_names: List; user_alias?: List }> {
  static override optionsSchema: OptionSpecs = {
    api_names: listOption('API names to assign.', true),
    user_alias: listOption('Aliases of the users to assign to. Defaults to the running user.'),
  }
  static installable: Installable = { files: noFiles, repeatable: true }
  static override outputs = { assigned: { type: 'integer' as const, description: 'How many assignments were created.' } }

  protected abstract readonly kind: Kind

  async execute(): Promise<TaskResult> {
    const { assignment, lookup, label } = this.kind
    const [users, permissions] = await Promise.all([this.users(), this.permissions()])
    const held = await this.org.query<Record<string, string>>(
      `SELECT AssigneeId, ${lookup} FROM ${assignment} WHERE AssigneeId IN (${quoteAll(users.map(user => user.Id))})`
      + ` AND ${lookup} IN (${quoteAll(permissions.map(permission => permission.Id))})`)
    const holds = new Set(held.map(row => `${row.AssigneeId}/${row[lookup]}`))
    const missing = users.flatMap(user => permissions
      .filter(permission => !holds.has(`${user.Id}/${permission.Id}`))
      .map(permission => ({ AssigneeId: user.Id, [lookup]: permission.Id })))
    if (missing.length) {
      const results = await this.org.connection.sobject(assignment).create(missing, { allowRecursive: true })
      const errors = results.flatMap(result => result.success ? [] : result.errors.map(error => error.message))
      if (errors.length) {
        throw new NimbaError('ASSIGNMENT_FAILED',
          `Salesforce refused ${errors.length} of ${missing.length} ${label} assignments: ${[...new Set(errors)].join(' ')}`)
      }
    }
    this.logger.info(`Assigned ${missing.length} ${label}(s). ${holds.size} already assigned.`)
    return { success: true, data: { assigned: missing.length } }
  }

  private async users(): Promise<User[]> {
    const aliases = toList(this.options.user_alias)
    const users = await this.org.query<User>('SELECT Id, Username FROM User WHERE '
      + (aliases.length ? `Alias IN (${quoteAll(aliases)})` : `Username = ${quote(this.org.identity.username)}`))
    if (!users.length) throw new NimbaError('USER_NOT_FOUND', `No user matches ${aliases.join(', ') || this.org.identity.username}.`)
    return users
  }

  private async permissions(): Promise<Permission[]> {
    const { object, names: fields, namespaced, label } = this.kind
    const wanted = toList(this.options.api_names)
    const local = wanted.map(name => namespaced ? name.replace(/^[A-Za-z]\w*?__/, '') : name)
    const rows = await this.org.query<Permission>(
      `SELECT Id, ${[...namespaced ? ['NamespacePrefix'] : [], ...fields].join(', ')} FROM ${object} WHERE `
      + fields.map(field => `${field} IN (${quoteAll([...new Set([...wanted, ...local])])})`).join(' OR '))
    return wanted.map(name => {
      const matches = rows.filter(row => this.namesOf(row).includes(name.toLowerCase()))
      if (matches.length === 1) return matches[0]!
      throw new NimbaError(matches.length ? 'PERMISSION_AMBIGUOUS' : 'PERMISSION_NOT_FOUND',
        matches.length ? `More than one ${label} is named ${name}. Add its namespace, as in ns__${name}.` : `No ${label} is named ${name}.`)
    })
  }

  /** The names a permission answers to. One in the org's own namespace also answers to its bare name. */
  private namesOf(row: Permission): string[] {
    const names = this.kind.names.map(field => String(row[field] ?? '').toLowerCase())
    const namespace = row.NamespacePrefix?.toLowerCase()
    if (!namespace) return names
    const qualified = names.map(name => `${namespace}__${name}`)
    return namespace === this.org.namespace?.toLowerCase() ? [...qualified, ...names] : qualified
  }
}

export class AssignPermissionSets extends AssignPermissions {
  static override description = 'Assign permission sets to users who do not have them.'
  protected readonly kind = { label: 'permission set', object: 'PermissionSet', names: ['Name'], namespaced: true,
    assignment: 'PermissionSetAssignment', lookup: 'PermissionSetId' }
}

export class AssignPermissionSetGroups extends AssignPermissions {
  static override description = 'Assign permission set groups to users who do not have them.'
  protected readonly kind = { label: 'permission set group', object: 'PermissionSetGroup', names: ['DeveloperName'], namespaced: true,
    assignment: 'PermissionSetAssignment', lookup: 'PermissionSetGroupId' }
}

export class AssignPermissionSetLicenses extends AssignPermissions {
  static override description = 'Assign permission set licenses to users who do not have them.'
  protected readonly kind = { label: 'permission set license', object: 'PermissionSetLicense',
    names: ['DeveloperName', 'PermissionSetLicenseKey'], namespaced: false,
    assignment: 'PermissionSetLicenseAssign', lookup: 'PermissionSetLicenseId' }
}
