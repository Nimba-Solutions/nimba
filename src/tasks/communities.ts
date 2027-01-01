import { setTimeout as pause } from 'node:timers/promises'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { incomplete, isComplete, report } from '../salesforce/outcomes.js'
import { poll } from '../salesforce/poll.js'
import { writeRecords } from '../salesforce/records.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { OrgCheck } from './checks.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Community = { id: string; name: string; status: string; siteUrl: string | null; urlPathPrefix: string | null; templateName: string; description: string | null }
const communitiesOf = async ({ connection }: Org) => (await connection.request<{ communities: Community[] }>('/connect/communities')).communities

type CreateOptions = { template: string; name: string; description?: string; url_path_prefix?: string; retries?: number; timeout?: number; skip_existing?: boolean }

export class CreateCommunity extends OrgTask<CreateOptions> {
  static override description = 'Create an Experience Cloud site.'
  static override optionsSchema: OptionSpecs = {
    template: { type: 'string', required: true, description: 'The name of the template, as list_community_templates shows it.' },
    name: { type: 'string', required: true, description: 'The name of the site.' },
    description: { type: 'string', description: 'The description of the site.' },
    url_path_prefix: { type: 'string', description: 'The last part of the address of the site.' },
    retries: { type: 'integer', minimum: 0, default: 6, description: 'How many times to ask again when Salesforce refuses to create the site.' },
    timeout: { type: 'number', minimum: 0, description: 'How many seconds to wait for the new site. There is no limit by default.' },
    skip_existing: { type: 'boolean', default: false, description: 'Do nothing, instead of failing, when the org has a site with this name.' },
  }
  static override outputs = { id: { type: 'string' as const, description: 'The ID of the site.' } }
  static installable: Installable = { files: noFiles, repeatable: false }

  async execute(): Promise<TaskResult> {
    const { name, skip_existing, timeout = Infinity } = this.options
    const existing = await this.find()
    if (existing) {
      const message = `The org already has a site named ${existing.name}.`
      if (!skip_existing) throw new NimbaError('SITE_EXISTS', `${message} Set skip_existing to leave it as it is.`)
      this.logger.info(message)
      return { success: true, data: { id: existing.id } }
    }
    this.logger.info(`Creating the site ${name}.`)
    // Without an answer, the site may never come, so this wait has an end. A new site can take five minutes.
    const seconds = await this.request() ? timeout : Math.min(timeout, 900)
    const since = Date.now()
    const { id } = await poll(async () => {
      const found = await this.find()
      if (!found && Date.now() - since >= seconds * 1000) {
        throw new NimbaError('SITE_NOT_FOUND', `The site ${name} did not appear in ${seconds} seconds. Salesforce may still create it, so look with list_communities before you try again.`)
      }
      return found
    }, this.ctx.signal)
    this.logger.info(`Created the site ${name}, ${id}.`)
    return { success: true, data: { id } }
  }

  private async find(): Promise<Community | undefined> {
    const wanted = this.options.name.toLowerCase()
    return (await communitiesOf(this.org)).find(({ name }) => name.toLowerCase() === wanted)
  }

  /** Ask for the site until Salesforce accepts. Returns whether Salesforce answered. */
  private async request(): Promise<boolean> {
    const { template: templateName, name, description = '', url_path_prefix: urlPathPrefix = '', retries = 6 } = this.options
    for (let attempt = 0; ; attempt++) {
      try {
        await this.org.connection.request({
          method: 'POST', url: '/connect/communities', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, description, templateName, urlPathPrefix }),
        })
        return true
      } catch (error) {
        if (error instanceof NimbaError) throw error
        const message = error instanceof Error ? error.message : String(error)
        const code = error instanceof Error && 'errorCode' in error ? String(error.errorCode) : undefined
        if (!code || /^ERROR_HTTP_5/.test(code)) {
          this.logger.warn(`Salesforce did not say whether it is creating the site: ${message}`)
          return false
        }
        // An earlier request can finish after Salesforce refused it.
        if (attempt > 0 && await this.find()) return true
        if (attempt >= retries) throw error
        this.logger.warn(`${message} Asking again.`)
        await pause(1000, undefined, { signal: this.ctx.signal })
      }
    }
  }
}

export class ListCommunities extends OrgCheck {
  static override description = 'The names of the Experience Cloud sites in the org.'
  protected async answer() {
    const communities = await communitiesOf(this.org)
    for (const { id, name, status, siteUrl, urlPathPrefix, templateName, description } of communities) {
      this.logger.info(`${name} (${id}): ${status}. Template: ${templateName}. Address: ${siteUrl ?? 'none'}. Path: ${urlPathPrefix || 'none'}.${description ? ` ${description}` : ''}`)
    }
    return communities.map(({ name }) => name)
  }
}

export class ListCommunityTemplates extends OrgCheck {
  static override description = 'The names of the templates that the org can create an Experience Cloud site from.'
  protected async answer() {
    const { templates } = await this.org.connection.request<{ templates: { templateName: string }[] }>('/connect/communities/templates')
    const names = templates.map(({ templateName }) => templateName)
    for (const name of names) this.logger.info(name)
    return names
  }
}

export class PublishCommunity extends OrgTask<{ name?: string; community_id?: string }> {
  static override description = 'Publish an Experience Cloud site.'
  static override optionsSchema: OptionSpecs = {
    name: { type: 'string', description: 'The name of the site.' },
    community_id: { type: 'string', pattern: '^\\w+$', description: 'The ID of the site, instead of its name.' },
  }
  static override outputs = { url: { type: 'string' as const, description: 'The address of the site.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { name, community_id } = this.options
    if (!name && !community_id) throw new NimbaError('INVALID_OPTIONS', 'Set name or community_id to say which site to publish.')
    const id = community_id ?? (await communitiesOf(this.org)).find(community => community.name === name)?.id
    if (!id) throw new NimbaError('SITE_NOT_FOUND', `The org has no site named ${name}.`)
    const { message, url } = await this.org.connection.request<{ message?: string; url?: string }>({
      method: 'POST', url: `/connect/communities/${id}/publish`, headers: { 'content-type': 'application/json' }, body: '{}',
    })
    this.logger.info(message ?? `Salesforce is publishing ${name ?? id}.`)
    return { success: true, data: { url } }
  }
}

type MemberOptions = { network_name: string; profile_names?: List; permission_set_names?: List }

export class CreateNetworkMemberGroups extends OrgTask<MemberOptions> {
  static override description = 'Give the users of profiles and permission sets access to an Experience Cloud site.'
  static override optionsSchema: OptionSpecs = {
    network_name: { type: 'string', required: true, description: 'The name of the site.' },
    profile_names: listOption('The names of the profiles.'),
    permission_set_names: listOption('The labels of the permission sets.'),
  }
  static override outputs = { created: { type: 'integer' as const, description: 'How many profiles and permission sets got access.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { network_name: name } = this.options
    const [network] = await this.org.query<{ Id: string }>(`SELECT Id FROM Network WHERE Name = ${quote(name)}`)
    if (!network) throw new NimbaError('SITE_NOT_FOUND', `The org has no site named ${name}.`)
    const parents = [...await this.idsOf('Profile', 'Name', toList(this.options.profile_names)), ...await this.idsOf('PermissionSet', 'Label', toList(this.options.permission_set_names))]
    const members = await this.org.query<{ ParentId: string }>(`SELECT ParentId FROM NetworkMemberGroup WHERE NetworkId = ${quote(network.Id)}`)
    const missing = parents.filter(parent => {
      const has = members.some(({ ParentId }) => ParentId === parent.id)
      if (has) this.logger.warn(`${parent.name} already has access to ${name}.`)
      return !has
    })
    const write = { operation: 'insert' as const, object: 'NetworkMemberGroup', records: missing.map(({ id }) => ({ NetworkId: network.Id, ParentId: id })) }
    const result = report(write, await writeRecords(this.org, write, this.ctx.signal))
    if (!isComplete([result])) throw incomplete([result], this.logger)
    if (missing.length) this.logger.info(`Gave access to ${name}: ${missing.map(parent => parent.name).join(', ')}.`)
    return { success: true, data: { created: missing.length } }
  }

  private async idsOf(object: string, field: string, names: readonly string[]): Promise<{ id: string; name: string }[]> {
    if (!names.length) return []
    const rows = await this.org.query<Record<string, string>>(`SELECT Id, ${field} FROM ${object} WHERE ${field} IN (${quoteAll(names)})`)
    return names.map(name => {
      const matches = rows.filter(row => row[field]!.toLowerCase() === name.toLowerCase())
      if (matches.length !== 1) throw new NimbaError('PERMISSION_NOT_FOUND', `${matches.length || 'No'} ${object} records have the ${field.toLowerCase()} ${name}. There must be exactly one.`)
      return { id: matches[0]!.Id!, name }
    })
  }
}
