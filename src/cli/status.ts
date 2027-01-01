import { DaemonError } from '@db-lyon/flowkit/daemon'
import type { Command } from 'commander'
import { z } from 'zod'
import { connect } from '../daemon/client.js'
import { NimbaError } from '../errors.js'
import { jobKinds } from '../salesforce/jobs-status.js'
import { heading, printJson, table } from './terminal.js'

const id = z.uuid()
const mode = z.enum(['read', 'plan', 'execute'])
const identity = z.object({ id: z.union([id, z.literal('owner')]), mode: z.union([mode, z.literal('owner')]) })
const sessions = z.array(z.object({ id, mode, expiresAt: z.int().nonnegative().max(8640000000000000), remainingRuns: z.int().nonnegative().optional() }))
const pending = z.array(z.object({ id, actor: id }))
const runs = z.array(z.object({
  id, state: z.enum(['running', 'waiting', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted']),
  request: z.object({ id }).optional(),
}))
const jobs = z.array(z.object({
  id, runId: id, kind: z.enum(jobKinds), state: z.enum(['intent', 'accepted', 'succeeded', 'failed', 'reviewed']),
}))

async function snapshot() {
  const client = await connect(false).catch(error => {
    if (error instanceof DaemonError && error.status === 404) return undefined
    throw error
  })
  if (!client) return { running: false } as const
  const session = identity.parse(await client.authority({ kind: 'whoami' }))
  const recent = runs.parse(await client.list())
  const active = recent.filter(run => ['running', 'waiting', 'cancelling'].includes(run.state))
  const interrupted = recent.filter(run => run.state === 'interrupted')
  const common = { running: true, session, active, interrupted } as const
  if (session.mode !== 'owner') return common
  const [clients, approvals, ledger] = await Promise.all([
    client.authority({ kind: 'list' }), client.authority({ kind: 'pending' }), client.inspect({ kind: 'jobs' }),
  ])
  return {
    ...common, sessions: sessions.parse(clients), approvals: pending.parse(approvals),
    jobs: jobs.parse(ledger).filter(job => job.state === 'intent' || job.state === 'accepted'),
  }
}

function show(status: Awaited<ReturnType<typeof snapshot>>) {
  if (!status.running) return heading('Daemon stopped')
  heading('Daemon running')
  table([
    ['Access', status.session.mode],
    ['Active runs', String(status.active.length)],
    ['Interrupted runs', String(status.interrupted.length)],
  ])
  for (const run of status.active) {
    table([[run.state, run.id]])
    if (run.request) table([['Retry request', run.request.id]])
  }
  for (const run of status.interrupted) table([['Review', 'nimba daemon review ' + run.id]])
  if (!('sessions' in status)) return
  table([
    ['Sessions', String(status.sessions.length)],
    ['Pending approvals', String(status.approvals.length)],
    ['Unresolved Salesforce jobs', String(status.jobs.length)],
  ])
  for (const session of status.sessions) {
    const budget = session.remainingRuns === undefined ? '' : ' · runs left ' + session.remainingRuns
    table([[session.mode, session.id + ' · expires ' + new Date(session.expiresAt).toISOString() + budget]])
  }
  for (const request of status.approvals) table([['Approval', request.id + ' · session ' + request.actor]])
  for (const job of status.jobs) {
    const action = status.active.some(run => run.id === job.runId)
      ? 'nimba daemon watch ' + job.runId
      : job.state === 'accepted' ? 'nimba daemon resume ' + job.id : 'nimba daemon review ' + job.runId
    table([[job.kind + ' · ' + job.state, job.id + '\n' + action]])
  }
  if (status.approvals.length) table([['Review requests', 'nimba session pending']])
}

export function statusCommand(program: Command) {
  program.command('status').description('Show daemon activity and unresolved work in this worktree.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const status = await snapshot().catch(error => {
        if (error instanceof z.ZodError) throw new NimbaError('INVALID_STATUS', 'The daemon returned an invalid status.')
        throw error
      })
      if (json) return printJson(status)
      show(status)
    })
}
