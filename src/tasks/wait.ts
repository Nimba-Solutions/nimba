import type { OptionSpec, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { injectNamespace, usesOf } from '../metadata/namespace.js'
import { poll } from '../salesforce/poll.js'
import { quote } from '../salesforce/soql.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

const intervalOption: OptionSpec = { type: 'number', minimum: 0, description: 'Seconds between checks. By default, the first checks are a second or two apart, and later ones 10 seconds.' }
type Value = string | number | boolean
type SettingOptions = { poll_interval?: number; object: string; field: string; value: Value; namespace_inject?: string | null; managed?: boolean; namespaced?: boolean }

export class CustomSettingValueWait extends OrgTask<SettingOptions> {
  static override description = "Wait until the org's default record of a hierarchy custom setting has a value."
  static override optionsSchema: OptionSpecs = {
    object: { type: 'string', required: true, description: 'The API name of the custom setting.' },
    field: { type: 'string', required: true, description: 'The API name of the field.' },
    value: { type: ['string', 'number', 'boolean'], required: true, description: 'The value to wait for. Uppercase and lowercase count as the same.' },
    namespace_inject: { type: ['string', 'null'], description: 'The namespace that replaces %%%NAMESPACE%%% in object and field.' },
    managed: { type: 'boolean', description: 'Fill the token with the namespace. Defaults to whether the org has the package of namespace_inject.' },
    namespaced: { type: 'boolean', description: 'Fill the token with the namespace too. Defaults to whether the org has the namespace of namespace_inject.' },
    poll_interval: intervalOption,
  }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { value, namespace_inject: namespace, managed, namespaced } = this.options
    const uses = await usesOf(this.org, { namespace_inject: namespace ?? undefined, managed, namespaced_org: namespaced })
    const inject = injectNamespace({ ...uses, managed: uses.managed || uses.namespacedOrg })
    const [object, field] = [this.options.object, this.options.field].map(name => inject('', name).content) as [string, string]
    let seen: string | undefined
    await poll(async () => {
      const rows = await this.org.query(`SELECT SetupOwnerId, ${field} FROM ${object}`)
      const row = rows.find(({ SetupOwnerId: owner }) => String(owner).startsWith('00D'))
      const found = row && Object.entries(row).find(([name]) => name.toLowerCase() === field.toLowerCase())?.[1]
      const state = row ? `is ${found}` : 'has no default record'
      if (state !== seen) this.logger.info(`${object}.${field} ${state}. Waiting for ${value}.`)
      seen = state
      return matches(found, value) || undefined
    }, this.ctx.signal, this.options.poll_interval)
    return { success: true }
  }
}

function matches(found: unknown, wanted: Value): boolean {
  if (found === undefined || found === null) return false
  return typeof found === 'number' ? found === Number(wanted) : String(found).toLowerCase() === String(wanted).toLowerCase()
}

type Job = { Id: string; Status: string; ExtendedStatus: string | null; NumberOfErrors: number; JobItemsProcessed: number; TotalJobItems: number; CreatedDate: string }
const finished = ['Completed', 'Aborted', 'Failed']

export class BatchApexWait extends OrgTask<{ class_name: string; poll_interval?: number }> {
  static override description = 'Wait until the latest batch or queueable job of an Apex class is done, with the jobs of that class it starts.'
  static override optionsSchema: OptionSpecs = {
    class_name: { type: 'string', required: true, minLength: 1, description: 'The name of the Apex class.' },
    poll_interval: intervalOption,
  }
  static override outputs = { jobs: { type: 'integer' as const, description: 'How many jobs ran.' }, batches: { type: 'integer' as const, description: 'How many batches they processed.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { class_name: name } = this.options
    const [latest] = await this.jobs('ORDER BY CreatedDate DESC LIMIT 1')
    if (!latest) throw new NimbaError('JOB_NOT_FOUND', `The org has no batch or queueable job of ${name}.`)
    const since = new Date(latest.CreatedDate).toISOString()
    const jobs = await poll(async () => {
      const jobs = await this.jobs(`AND CreatedDate >= ${since} ORDER BY CreatedDate`)
      this.logger.info(`${name}: ${total(jobs, 'JobItemsProcessed')} of ${total(jobs, 'TotalJobItems')} batches in ${jobs.length} job(s).`)
      return jobs.length && jobs.every(({ Status }) => finished.includes(Status)) ? jobs : undefined
    }, this.ctx.signal, this.options.poll_interval)
    const failed = jobs.filter(job => job.Status !== 'Completed' || job.NumberOfErrors > 0)
    if (failed.length) {
      throw new NimbaError('JOB_FAILED', failed.map(({ Id, Status, NumberOfErrors: errors, ExtendedStatus: reason }) =>
        `Job ${Id} of ${name} ended as ${Status} with ${errors} failed batch(es).${reason ? ` ${reason}` : ''}`).join('\n'))
    }
    return { success: true, data: { jobs: jobs.length, batches: total(jobs, 'JobItemsProcessed') } }
  }

  private jobs(rest: string): Promise<Job[]> {
    return this.org.query<Job>('SELECT Id, Status, ExtendedStatus, NumberOfErrors, JobItemsProcessed, TotalJobItems, CreatedDate FROM AsyncApexJob'
      + ` WHERE JobType IN ('BatchApex', 'Queueable') AND ApexClass.Name = ${quote(this.options.class_name)} ${rest}`)
  }
}

const total = (jobs: Job[], field: 'JobItemsProcessed' | 'TotalJobItems') => jobs.reduce((sum, job) => sum + job[field], 0)
