import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import { readCsv, writeCsv } from '../packages/csv.js'
import { largestBatch, orgsToUpgrade, publishedVersions, pushEnd, schedulePush, unsuccessfulJobs, versionNumbered } from '../packages/push.js'
import { quoteAll } from '../salesforce/soql.js'
import { OrgTask } from './task.js'

type PushOptions = { namespace?: string | null; metadata_package_id?: string | null; start_time?: string; batch_size?: number; dry_run?: boolean }

const pushOptions: OptionSpecs = {
  namespace: { type: ['string', 'null'], description: 'The namespace of the package.' },
  metadata_package_id: { type: ['string', 'null'], pattern: '^033\\w{12}(\\w{3})?$', description: 'The ID of the package, which starts with 033. It replaces the namespace.' },
  start_time: { type: 'string', description: 'When to upgrade the orgs, such as 2030-01-31T06:00Z. A time without a zone is in UTC, and now starts at once. Defaults to five minutes from now.' },
  batch_size: { type: 'integer', minimum: 1, maximum: largestBatch, default: largestBatch, description: 'How many orgs to send to Salesforce at a time.' },
  dry_run: { type: 'boolean', default: false, description: 'Only log how many orgs would get the version.' },
}

/** Schedules an upgrade of a package in the orgs of its customers. The org of the run is the one that publishes the package. */
abstract class PushUpgrade<Options extends PushOptions> extends OrgTask<Options> {
  static override outputs = { request_id: { type: 'string' as const, description: 'The ID of the push request. Missing when no org was scheduled.' } }

  /** The version to push, and the IDs of the orgs to push it to. */
  protected abstract choose(): Promise<{ versionId: string; orgs: string[] }>

  async execute(): Promise<TaskResult> {
    const { batch_size: batchSize = largestBatch, dry_run } = this.options
    // A push reaches other people's orgs, so whatever can fail comes before it.
    const { start, soon } = startTime(this.options.start_time)
    const { versionId, orgs: chosen } = await this.choose()
    // The same ID can have 15 or 18 characters.
    const orgs = [...new Map(chosen.map(id => [id.slice(0, 15), id])).values()]
    this.logger.info(`Version ${versionId} goes to ${orgs.length} org(s)${orgs.length < chosen.length ? `, after ${chosen.length - orgs.length} duplicate(s)` : ''}.`)
    if (dry_run || !orgs.length) {
      this.logger.info('Nothing was scheduled.')
      return { success: true, data: {} }
    }
    const request = await schedulePush(this.org, { versionId, orgs, start, batchSize }, this.logger, this.ctx.signal)
    if (!request) return { success: true, data: {} }
    this.logger.info(`Push request ${request} starts at ${start.toISOString()}.`)
    if (soon) await this.report(request)
    return { success: true, data: { request_id: request } }
  }

  private async report(request: string) {
    this.logger.info('Waiting for the orgs to be upgraded.')
    const status = await pushEnd(this.org, request, this.ctx.signal)
    const jobs = await unsuccessfulJobs(this.org, request)
    const failures = new Map<string, number>()
    for (const { records } of jobs.flatMap(job => job.PackagePushErrors ?? [])) {
      for (const { ErrorType, ErrorTitle, ErrorMessage, ErrorDetails } of records) {
        const error = [ErrorType, ErrorTitle, ErrorMessage, ErrorDetails].filter(Boolean).join(': ')
        failures.set(error, (failures.get(error) ?? 0) + 1)
      }
    }
    const canceled = jobs.filter(job => job.Status === 'Canceled').length
    const log = jobs.length ? this.logger.warn : this.logger.info
    log.call(this.logger, `Push request ${request} ended as ${status}: ${jobs.length - canceled} org(s) failed and ${canceled} were canceled.`)
    for (const [error, count] of failures) this.logger.warn(`${count} org(s) failed with ${error}`)
  }
}

/** Run at once, or later. A time that passed is an error, because Salesforce would start the push immediately. */
function startTime(text: string | undefined): { start: Date; soon: boolean } {
  const now = Date.now()
  const start = text === undefined ? now + 5 * 60_000 : text.toLowerCase() === 'now' ? now + 5_000
    : Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(text) || !text.includes('T') ? text : `${text}Z`)
  if (Number.isNaN(start)) throw new NimbaError('INVALID_OPTIONS', `${text} is not a time. Write it as 2030-01-31T06:00Z.`)
  if (start < now) throw new NimbaError('INVALID_OPTIONS', `The start time ${text} has passed.`)
  return { start: new Date(start), soon: start - now < 60_000 }
}

type ListOptions = PushOptions & { orgs?: string; csv?: string; csv_field_name?: string; version?: string; version_id?: string }

export class PushToOrgs extends PushUpgrade<ListOptions> {
  static override description = 'Schedule the upgrade of a managed package in the orgs that a file lists. The org is the one that publishes the package.'
  static override optionsSchema: OptionSpecs = {
    orgs: { type: 'string', description: 'A file with an org ID at the start of each line. Set this or csv.' },
    csv: { type: 'string', description: 'A CSV file with a column of org IDs.' },
    csv_field_name: { type: 'string', description: 'The name of that column. Defaults to OrganizationId.' },
    version: { type: 'string', description: 'The number of the version to push, such as "1.2". Set this or version_id.' },
    version_id: { type: 'string', pattern: '^04t\\w{12}(\\w{3})?$', description: 'The ID of the version to push, which starts with 04t.' },
    ...pushOptions,
  }

  protected async choose() {
    const { orgs: file, csv, csv_field_name: column = 'OrganizationId', version, version_id, metadata_package_id, namespace } = this.options
    if (!file === !csv) throw new NimbaError('INVALID_OPTIONS', 'Set either orgs or csv.')
    if (!version && !version_id) throw new NimbaError('INVALID_OPTIONS', 'Set version or version_id.')
    const text = await readFile(resolve(this.ctx.projectDir, file ?? csv!), 'utf8')
    const orgs = file ? text.split('\n').flatMap(line => line.trim().split(/\s+/)[0] || []) : columnOf(text, column, csv!)
    const wrong = orgs.filter(id => !/^00D\w{12}(\w{3})?$/.test(id))
    if (wrong.length) throw new NimbaError('INVALID_OPTIONS', `${file ?? csv} has ${wrong.length} value(s) that are not org IDs, such as "${wrong[0]}".`)
    const versions = await publishedVersions(this.org, metadata_package_id, namespace)
    if (version_id && !versions.some(({ id }) => id.slice(0, 15) === version_id.slice(0, 15))) {
      throw new NimbaError('VERSION_NOT_FOUND', `The package has no version with the ID ${version_id}.`)
    }
    return { versionId: version_id ?? versionNumbered(versions, version!).id, orgs }
  }
}

function columnOf(text: string, column: string, file: string): string[] {
  const [header = [], ...rows] = readCsv(text)
  const at = header.indexOf(column)
  if (at < 0) throw new NimbaError('INVALID_OPTIONS', `${file} has no column ${column}.`)
  return rows.map(row => row[at] ?? '')
}

type SubscriberOptions = PushOptions & { version: string; min_version?: string; subscriber_where?: string }

export class PushToSubscribers extends PushUpgrade<SubscriberOptions> {
  static override description = 'Schedule the upgrade of a managed package in the orgs that have an older version. The org is the one that publishes the package.'
  static override optionsSchema: OptionSpecs = {
    version: { type: 'string', required: true, description: 'The number of the version to push, such as "1.2".' },
    min_version: { type: 'string', description: 'Leave out the orgs on a version before this one.' },
    subscriber_where: { type: 'string', minLength: 1, description: "A SOQL condition on PackageSubscriber that chooses the orgs, such as OrgType = 'Sandbox'." },
    ...pushOptions,
  }

  protected async choose() {
    const { version, min_version, subscriber_where: where, metadata_package_id, namespace } = this.options
    const versions = await publishedVersions(this.org, metadata_package_id, namespace)
    const target = versionNumbered(versions, version)
    const oldest = min_version ? versionNumbered(versions, min_version) : undefined
    return { versionId: target.id, orgs: await orgsToUpgrade(this.org, versions, target, { oldest, where }) }
  }
}

const columns = ['OrganizationId', 'OrgName', 'OrgType', 'OrgStatus', 'InstanceName', 'ErrorSeverity', 'ErrorTitle', 'ErrorType', 'ErrorMessage', 'Gack Id', 'Stacktrace Id']
type Subscriber = { OrgKey: string; OrgName: string | null; OrgType: string | null; OrgStatus: string | null; InstanceName: string | null }

export class ReportPushFailures extends OrgTask<{ request_id: string; result_file?: string; ignore_errors?: List }> {
  static override description = 'Write the orgs that a push upgrade did not reach to a CSV file, with the reasons.'
  static override optionsSchema: OptionSpecs = {
    request_id: { type: 'string', required: true, minLength: 1, description: 'The ID of the push request.' },
    result_file: { type: 'string', default: 'push_fails.csv', description: 'The file to write.' },
    ignore_errors: listOption('The titles and types of errors to leave out.'),
  }

  async execute(): Promise<TaskResult> {
    const { request_id, result_file = 'push_fails.csv' } = this.options
    const ignored = toList(this.options.ignore_errors)
    const jobs = await unsuccessfulJobs(this.org, request_id)
    if (!jobs.length) {
      this.logger.info('Every job succeeded, or the request has none. No file was written.')
      return { success: true }
    }
    const failures = jobs.map(({ SubscriberOrganizationKey: key, PackagePushErrors: errors }) => {
      const error = errors?.records[0]
      const [, gack = '', stacktrace = ''] = /([\d-]+) \(([\d-]+)\)/.exec(error?.ErrorMessage ?? '') ?? []
      return { key, error, gack, stacktrace }
    }).filter(({ error }) => ![error?.ErrorTitle, error?.ErrorType].some(name => name && ignored.includes(name)))
    failures.sort((a, b) => compare(a.stacktrace, b.stacktrace) || compare(a.error?.ErrorTitle ?? '', b.error?.ErrorTitle ?? ''))
    const subscribers = await this.subscribers(failures.map(({ key }) => key))
    const rows = failures.map(({ key, error, gack, stacktrace }) => {
      const org = subscribers.get(key.slice(0, 15))
      return [key, org?.OrgName, org?.OrgType, org?.OrgStatus, org?.InstanceName, error?.ErrorSeverity, error?.ErrorTitle, error?.ErrorType, error?.ErrorMessage, gack, stacktrace].map(value => value ?? '')
    })
    await writeFile(resolve(this.ctx.projectDir, result_file), writeCsv([columns, ...rows]))
    this.logger.info(`Wrote ${rows.length} failure(s) to ${result_file}, and left out ${jobs.length - rows.length}.`)
    return { success: true }
  }

  private async subscribers(keys: readonly string[]): Promise<Map<string, Subscriber>> {
    const found = new Map<string, Subscriber>()
    for (let at = 0; at < keys.length; at += 100) {
      const rows = await this.org.query<Subscriber>(`SELECT OrgKey, OrgName, OrgType, OrgStatus, InstanceName FROM PackageSubscriber WHERE OrgKey IN (${quoteAll(keys.slice(at, at + 100))})`)
      for (const row of rows) found.set(row.OrgKey.slice(0, 15), row)
    }
    return found
  }
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
