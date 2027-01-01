import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { JsonFile } from '../json-file.js'
import { stopWhenCancelled, writePolicy } from './guards.js'
import { jobStatus, jobKinds } from './jobs-status.js'
import { Org } from './org.js'
import { poll } from './poll.js'
import type { OrgIdentity } from './requests.js'

const record = z.object({
  id: z.string().uuid(), runId: z.string(), kind: z.enum(jobKinds),
  orgId: z.string(), username: z.string(), orgKind: z.enum(['scratch', 'sandbox', 'production']),
  state: z.enum(['intent', 'accepted', 'succeeded', 'failed', 'reviewed']),
  reviewedAt: z.iso.datetime().optional(),
  expectedRows: z.int().nonnegative().optional(), salesforceId: z.string().optional(), resultId: z.string().optional(), updatedAt: z.string(),
})
const ledger = z.object({ jobs: z.array(record).default([]) })
type Stored = z.infer<typeof record>
export type SalesforceJob = Omit<Stored, 'username' | 'orgKind'>
const visible = ({ username, orgKind, ...publicFields }: Stored): SalesforceJob => publicFields
const active = new AsyncLocalStorage<{ runId: string; file: JsonFile<typeof ledger> }>()

async function change(file: JsonFile<typeof ledger>, id: string, next: Pick<Stored, 'state' | 'salesforceId' | 'resultId'>) {
  await file.update(({ jobs }) => {
    const job = jobs.find(item => item.id === id)
    if (!job) throw new NimbaError('JOB_NOT_FOUND', 'The Salesforce job record is missing.')
    if (job.state !== 'intent' && job.state !== 'accepted') return
    Object.assign(job, next, { updatedAt: new Date().toISOString() })
  })
}

/** Persist before sending. Without an accepted ID, the outcome is unknown and must never be replayed. */
export async function beginJob({ identity }: Org, kind: Stored['kind'], expectedRows?: number) {
  const context = active.getStore()
  if (!context) return
  const { runId, file } = context
  const id = randomUUID()
  const { orgId, username, kind: orgKind } = identity
  await file.update(({ jobs }) => {
    const pending = jobs.find(job => job.kind === kind && job.orgId.slice(0, 15) === orgId.slice(0, 15)
      && (job.state === 'intent' || job.state === 'accepted' && job.runId !== runId))
    if (pending) {
      const next = pending.state === 'intent' ? 'Check Salesforce before retrying.' : `Run nimba daemon resume ${pending.id}.`
      throw new NimbaError('JOB_PENDING', `An earlier ${kind} job is unresolved for this org. ${next} Run nimba daemon review ${pending.runId} for details.`)
    }
    jobs.push({ id, runId, orgId, username: username.includes('!') ? '' : username, orgKind, kind, expectedRows, state: 'intent', updatedAt: new Date().toISOString() })
  })
  return {
    async accepted(salesforceId?: string) {
      if (!salesforceId) throw new NimbaError('JOB_ID_MISSING', 'Salesforce did not return a job ID. Check the org before retrying.')
      await change(file, id, { state: 'accepted', salesforceId })
    },
    finish(success: boolean, resultId?: string) {
      return change(file, id, { state: success ? 'succeeded' : 'failed', resultId })
    },
  }
}

function verify(job: Stored, identity: OrgIdentity) {
  if (identity.orgId !== job.orgId || identity.username !== job.username || identity.kind !== job.orgKind) {
    throw new NimbaError('JOB_ORG_MISMATCH', 'The connected Salesforce org or user differs from the one that submitted this job.')
  }
}

export class SalesforceJobs {
  private readonly file: JsonFile<typeof ledger>

  constructor(file: string) {
    this.file = new JsonFile(file, ledger)
  }

  async track<T>(runId: string, work: () => Promise<T>): Promise<T> {
    if (this.list(runId).some(job => job.state === 'intent' || job.state === 'accepted')) {
      throw new NimbaError('JOB_PENDING', 'Check the pending Salesforce jobs before starting this run again.')
    }
    return active.run({ file: this.file, runId }, work)
  }

  list(runId?: string): SalesforceJob[] {
    return this.file.read().jobs.filter(job => runId === undefined || job.runId === runId).map(visible)
  }

  private get(id: string): Stored {
    const job = this.file.read().jobs.find(item => item.id === id)
    if (!job) throw new NimbaError('JOB_NOT_FOUND', 'No Salesforce job has that ID.')
    return job
  }

  private async connect(job: Stored, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!job.username) throw new NimbaError('JOB_ORG_UNAVAILABLE', 'This job used a temporary login. Check its status in Salesforce.')
    return Org.connect(job.username, [
      stopWhenCancelled(signal),
      writePolicy({ scratch: 'deny', production: 'deny', sandbox: 'deny' }, async () => false),
    ]).catch(() => {
      throw new NimbaError('JOB_ORG_UNAVAILABLE', 'The Salesforce authorization for this job is unavailable.')
    })
  }

  /** A human decision never turns an interrupted run into a successful run. */
  async reconcile(id: string, decision: string): Promise<SalesforceJob> {
    const job = this.get(id)
    const reviewed = decision === 'verified-closed'
    if (job.state !== 'intent' && !(reviewed && job.state === 'accepted'))
      throw new NimbaError('JOB_CHANGED', 'Only a pending job can be closed. Only an unconfirmed submission can be linked.')
    let result: Awaited<ReturnType<typeof jobStatus>>
    if (!reviewed) {
      if (!/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(decision))
        throw new NimbaError('JOB_ID_INVALID', 'Supply the Salesforce request ID or verified-closed after checking the org.')
      const org = await this.connect(job)
      verify(job, org.identity)
      result = await jobStatus(org, job.kind, decision, job.expectedRows)
    }
    await this.file.update(({ jobs }) => {
      const current = jobs.find(item => item.id === id)
      if (!current || current.state !== job.state || current.salesforceId !== job.salesforceId)
        throw new NimbaError('JOB_CHANGED', 'The submission has already been reconciled.')
      if (!reviewed && jobs.some(item => item.orgId.slice(0, 15) === job.orgId.slice(0, 15) &&
        item.salesforceId?.slice(0, 15) === decision.slice(0, 15)))
        throw new NimbaError('JOB_ID_IN_USE', 'This Salesforce request already belongs to another job.')
      current.updatedAt = current.reviewedAt = new Date().toISOString()
      current.state = reviewed ? 'reviewed' : 'accepted'
      if (!reviewed) Object.assign(current, { salesforceId: decision }, result)
    })
    return visible(this.get(id))
  }

  /** Refresh only the remote status. This never repeats a task or writes retrieved files. */
  async resume(id: string, org?: Org): Promise<SalesforceJob> {
    const job = this.get(id)
    if (org) verify(job, org.identity)
    if (job.state === 'intent') throw new NimbaError('JOB_UNCONFIRMED', 'Salesforce may have received this request. Check the org before retrying.')
    if (job.state !== 'accepted') return visible(job)
    const connection = org ?? await this.connect(job)
    verify(job, connection.identity)
    if (!job.salesforceId) throw new NimbaError('JOB_ID_MISSING', 'The accepted job has no Salesforce ID.')
    const result = await jobStatus(connection, job.kind, job.salesforceId, job.expectedRows)
    if (result) await change(this.file, id, result)
    return visible(this.get(id))
  }

  /** Each inaccessible org remains pending for the next explicit check or restart. */
  async recover(signal?: AbortSignal): Promise<void> {
    const pending = this.file.read().jobs.filter(job => job.state === 'accepted')
    await Promise.allSettled(pending.map(async job => {
      const org = await this.connect(job, signal)
      await poll(async () => {
        signal?.throwIfAborted()
        return (await this.resume(job.id, org)).state === 'accepted' ? undefined : true
      }, signal)
    }))
  }
}
