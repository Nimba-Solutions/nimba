import { ProjectPlugins } from './plugins.js'
import { handleFeedback, isFeedback } from '../feedback/index.js'
import { reviewRun } from './review.js'
import { access, sessionToken, plan, staticPlan } from './access.js'
import { settings, withPolicy } from '../policy.js'
import { Mutations, type Mutation } from '../salesforce/mutations.js'
import { withTaskFiles } from '../task-files.js'
import { DaemonTurns, type TurnSummary } from './turns.js'
import type { SalesforceJob } from '../salesforce/jobs.js'
import { OrgSessions } from '../salesforce/sessions.js'
import { SalesforceJobs } from '../salesforce/jobs.js'
import { recoveryRequests } from '../recovery/task.js'
import { callbacks, restoreErrors } from './callbacks.js'
import type { Action, CallOptions, Request } from './contract.js'
import { dispatch } from './dispatch.js'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { connectProjectDaemon, DaemonError, startProjectDaemon } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { daemonRequest, execute, type startRequest } from './run.js'

const version = z.string().parse(createRequire(import.meta.url)('../../package.json').version)
const project = (root = process.cwd()) => ({
  root, directory: join(homedir(), '.nimba', 'daemons'),
  version: version + '/4/' + createHash('sha256').update(JSON.stringify(Object.entries(process.env)
    .map(([key, value]) => [process.platform === 'win32' ? key.toUpperCase() : key, value]).sort())).digest('hex'),
})

export async function start(input: z.infer<typeof startRequest>) {
  try {
    return await (await connect()).start(input)
  } catch (error) {
    if (error instanceof DaemonError && error.message.startsWith('Daemon version changed')) {
      throw new NimbaError('DAEMON_CHANGED', 'Nimba or the client environment changed. Finish active work, run "nimba daemon stop" and start the run again.')
    }
    throw error
  }
}

export async function serve() {
  if (process.env.NIMBA_SESSION_FILE !== undefined) throw new NimbaError('OWNER_REQUIRED', 'Only the owner can start a daemon.')
  const root = process.cwd()
  const host = project(root)
  const identity = statSync(root, { bigint: true })
  // Apply the SDK default only inside the host. Client discovery must use the caller's unchanged environment.
  if (process.env.SF_ORG_CAPITALIZE_RECORD_TYPES === undefined) {
    const { ConfigAggregator } = await import('@salesforce/core/configAggregator')
    if ((await ConfigAggregator.create()).getInfo('org-capitalize-record-types').value === undefined)
      process.env.SF_ORG_CAPITALIZE_RECORD_TYPES = 'true'
  }
  const environment = project(root).version
  const sessions = new OrgSessions()
  const plugins = new ProjectPlugins()
  let journal: string
  let mutations: Mutations
  let jobs: SalesforceJobs
  let turns!: DaemonTurns
  function original() {
    const current = statSync(root, { bigint: true })
    return current.ino === identity.ino && current.dev === identity.dev
  }
  // Flowkit admits one run per worktree. Release the Windows directory handle between runs.
  async function own<T>(id: string, work: () => Promise<T>, remote = false) {
    if (environment !== project(root).version) throw new NimbaError('ENV_CHANGED', 'The daemon environment changed. Restart it with nimba daemon stop.')
    if (!original()) throw new Error('Project directory replaced.')
    process.chdir(root)
    try { return await withPolicy(root, () => sessions.run(() => withTaskFiles(root, id, () => mutations.run(id, () => jobs.track(id, () => plugins.run(root, work, remote)))))) }
    finally { process.chdir(tmpdir()) }
  }
  const daemon = await startProjectDaemon({
    ...host,
    access: (method, input) => access(root, method, input),
    resources: () => ['workspace'],
    initialize(directory, signal) {
      journal = directory
      mutations = new Mutations(join(directory, 'writes'), join(homedir(), '.nimba', 'org-leases'))
      turns = new DaemonTurns(join(directory, 'sessions.sqlite'))
      jobs = new SalesforceJobs(join(directory, 'salesforce.json'))
      void sessions.run(() => jobs.recover(signal)).catch(() => { /* explicit resume remains available */ })
    },
    async inspect(raw) {
      if (isFeedback(raw)) return handleFeedback(root, raw)
      const preview = plan.safeParse(raw)
      if (preview.success) return staticPlan(root, preview.data.flow)
      if (z.strictObject({ kind: z.literal('settings') }).safeParse(raw).success) return settings(root)
      const { kind, id } = z.strictObject({ kind: z.enum(['jobs', 'turns', 'writes']), id: z.uuid().optional() }).parse(raw)
      if (kind === 'writes') return mutations.list(z.uuid().parse(id))
      if (kind === 'jobs') return jobs.list(id)
      return turns.turnHistory(z.uuid().parse(id))
    },
    async lookup(raw) {
      const input = daemonRequest.parse(raw)
      if (input.sessionId && input.turnId) return turns.lookup(input.sessionId, input.turnId, input)
    },
    execute: (input, ctx) => own(ctx.id, async () => {
      const request = daemonRequest.parse(input)
      if (!request.sessionId || !request.turnId) return execute(input, ctx, root, journal)
      const prior = await turns.execute(request.sessionId, request.turnId, ctx, request, () => execute(input, ctx))
      if (prior) {
        ctx.emit('turn_replayed', prior)
        if (prior.state !== 'succeeded') ctx.fail()
      }
    }, !!daemonRequest.parse(input).remoteRevision || !!ctx.actor && ctx.actor !== 'owner'),
    invoke: (input, ctx, cb) => own(ctx.id, () => dispatch(input, ctx, cb, jobs)),
  })
  process.chdir(tmpdir())
  const monitor = setInterval(() => {
    try { if (original()) return plugins.idle(root) } catch { /* project removed */ }
    void daemon.close()
  }, 3000)
  try { await daemon.closed } finally { clearInterval(monitor); await Promise.all([turns.close(), plugins.close()]) }
}

export async function review(id: string, root = process.cwd()) {
  return reviewRun(await connect(true, root), id)
}

export async function history(id: string, root = process.cwd()) {
  return (await connect(true, root)).inspect<TurnSummary[]>({ kind: 'turns', id })
}

export async function writesFor(id: string, root = process.cwd()) {
  return (await connect(true, root)).inspect<Mutation[]>({ kind: 'writes', id })
}

export async function jobsFor(id?: string, root = process.cwd()) {
  return (await connect(true, root)).inspect<SalesforceJob[]>({ kind: 'jobs', id })
}

export async function invoke<T>(root: string, action: Action, options: CallOptions = {}): Promise<T> {
  const recovery = options.recovery && recoveryRequests.get(options.recovery)
  const input: Request = {
    action, org: options.org, customRecovery: !!options.recovery && !recovery,
    recovery: recovery && (recovery.override ?? {}), hooks: options.observe ? [] : Object.keys(options.progress ?? {}),
    guards: (options.guards ?? []).map(({ name, order, after }) => ({ name, order, after: !!after })),
  }
  const daemon = await connect(true, root, true)
  try {
    const result = await daemon.invoke<T>(input, callbacks(options), options.signal)
    restoreErrors(result)
    return result
  } catch (error) {
    restoreErrors(error)
    throw error
  }
}

export function connect(launch = true, root = process.cwd(), replaceIdle = false) {
  return connectProjectDaemon({
    ...project(root), replaceIdle, sessionToken: sessionToken(root),
    launch: launch ? { command: process.execPath, args: [join(import.meta.dirname, '../cli/index.js'), 'daemon', 'serve'] } : undefined,
  })
}

export async function status() {
  try {
    const runs = await (await connect(false)).list()
    return { running: true, active: runs.find(run => ['running', 'waiting', 'cancelling'].includes(run.state))?.id }
  } catch (error) {
    if (error instanceof DaemonError && error.status === 404) return { running: false }
    throw error
  }
}

export const watchFields = {
  id: z.uuid(),
  after: z.int().nonnegative().default(0),
  wait: z.int().min(0).max(45).default(20),
}

export const watchRequest = z.strictObject(watchFields)

export async function watch({ id, after, wait }: z.infer<typeof watchRequest>, signal?: AbortSignal) {
  const daemon = await connect()
  const end = Date.now() + wait * 1000
  let run = await daemon.get(id)
  while (run.cursor === after && ['running', 'cancelling'].includes(run.state) && Date.now() < end) {
    await pause(Math.min(350, end - Date.now()), undefined, { signal })
    run = await daemon.get(id)
  }
  // Keep the response inside one MCP message. The run can advance between the two reads.
  const events = []
  let size = JSON.stringify(run).length
  for (const event of await daemon.events(id, after)) {
    size += JSON.stringify(event).length + 1
    if (size > 19000 || event.seq > run.cursor) break
    events.push(event)
  }
  return { run, events, cursor: events.at(-1)?.seq ?? after }
}
