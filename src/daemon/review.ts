import { DaemonError, type DaemonClient, type RunEvent } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import type { SalesforceJob } from '../salesforce/jobs.js'
import type { Mutation } from '../salesforce/mutations.js'
import { NimbaError } from '../errors.js'

const step = z.object({
  step: z.number(), path: z.string().regex(/^\d+(?:\/\d+)*$/).optional(),
  state: z.enum(['skipped', 'done', 'failed']).optional(),
})

function steps(events: RunEvent[]) {
  return events.flatMap(event => {
    if (event.type !== 'step_started' && event.type !== 'step_finished') return []
    const detail = step.parse(event.detail)
    return [{ seq: event.seq, ...detail, state: detail.state ?? 'started' }]
  })
}

/** Keep Salesforce evidence owner-only. A terminal remote job says nothing about later flow steps. */
export async function reviewRun(client: DaemonClient, runId: string) {
  const id = z.uuid().parse(runId)
  const run = await client.get(id).catch(error => {
    if (error instanceof DaemonError && error.status === 404) return undefined
    throw error
  })
  const events = run ? await client.events(id) : []
  const jobs = await client.inspect<SalesforceJob[]>({ kind: 'jobs', id })
  const writes = await client.inspect<Mutation[]>({ kind: 'writes', id })
  if (!run && !jobs.length && !writes.length) throw new NimbaError('RUN_NOT_FOUND', 'No history remains for this run.')
  const incomplete = !run || (events[0]?.seq ?? 1) !== 1
  const unanswered = writes.filter(write => write.status === undefined).map(write => write.id)
  const actions = []
  if (run && ['running', 'waiting', 'cancelling'].includes(run.state)) {
    actions.push(`Follow the active run with nimba daemon watch ${id}.`)
  } else {
    for (const job of jobs) {
      if (job.state === 'intent') actions.push(`Check the ${job.kind} request in Salesforce. If found, run nimba daemon reconcile ${job.id} <salesforce-id>.`)
      if (job.state === 'accepted') actions.push(`Refresh the ${job.kind} status with nimba daemon resume ${job.id}.`)
    }
    if (unanswered.length) actions.push('Check writes without a recorded response in Salesforce before retrying.')
    if (incomplete) actions.push('Some run history has expired. Verify earlier steps independently.')
    if (run?.state === 'interrupted') actions.push('Check completed steps and local outputs before continuing. The interrupted run will not restart.')
  }
  return { id, state: run?.state ?? 'expired', incomplete, steps: steps(events), jobs,
    writes: { total: writes.length, unanswered }, actions }
}
