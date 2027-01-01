import type { Command } from 'commander'
import { invoke, connect, history, jobsFor, review, writesFor, serve, start, status, watch, watchRequest } from '../daemon/client.js'
import { startRequest } from '../daemon/run.js'
import { NimbaError } from '../errors.js'
import { printJson } from './terminal.js'

export function daemonCommands(program: Command) {
  const daemon = program.command('daemon').description('Manage runs in this worktree. All commands return JSON.')
  daemon.command('serve', { hidden: true }).action(serve)
  daemon.command('start <kind> <name>').description('Start a task or flow in this trusted project.')
    .option('--org <name>', 'existing scratch org name or alias')
    .option('--session <uuid>', 'durable session ID, paired with --turn')
    .option('--turn <uuid>', 'stable request ID within that session')
    .action(async (kind: string, name: string, { org, session, turn }: { org?: string; session?: string; turn?: string }) => {
      const request = startRequest.safeParse({ kind, name, org, sessionId: session, turnId: turn })
      if (!request.success) throw new NimbaError('INVALID_RUN', 'Use task or flow, a local name and an optional org alias. Supply --session and --turn together as UUIDs.')
      printJson(await start(request.data))
    })
  daemon.command('status [id]').description('Show the daemon or a specific run.')
    .action(async (id?: string) => printJson(id ? await (await connect()).get(id) : await status()))
  daemon.command('turns <session>').description('List durable turns for a session.')
    .action(async (session: string) => printJson(await history(session)))
  daemon.command('writes <run>').description('Show write attempts and response codes for one run.')
    .action(async (run: string) => printJson(await writesFor(run)))
  daemon.command('jobs [run]').description('List Salesforce job IDs and recorded states.')
    .action(async (runId?: string) => printJson(await jobsFor(runId)))
  daemon.command('review <run>').description('Review steps, Salesforce jobs and unanswered writes after an interruption.')
    .action(async (id: string) => printJson(await review(id)))
  daemon.command('reconcile <id> <decision>').description('Link an unconfirmed job to its Salesforce ID or record verified-closed after manual verification.')
    .action(async (id: string, decision: string) => printJson(await invoke(process.cwd(), { kind: 'reconcile', id, decision })))
  daemon.command('resume <id>').description('Refresh a Salesforce job by its local ID without resubmitting it.')
    .action(async (id: string) => printJson(await invoke(process.cwd(), { kind: 'resume', id })))
  daemon.command('list').description('List recent runs.').action(async () => printJson(await (await connect()).list()))
  daemon.command('watch <id>').description('Read the next page of events and the current run.')
    .option('--after <cursor>', 'last event cursor', Number)
    .option('--wait <seconds>', 'wait up to 45 seconds for a change', Number)
    .action(async (id: string, options: { after?: number; wait?: number }) => printJson(await watch(watchRequest.parse({ id, ...options }))))
  daemon.command('retry <id> <request>').description('Retry the failed scratch deployment after editing Apex.')
    .action(async (id: string, request: string) => printJson(await (await connect(false)).decide(id, request, 'retry')))
  daemon.command('cancel <id>').description('Cancel an active run. Salesforce may finish work it already accepted.')
    .action(async (id: string) => printJson(await (await connect(false)).cancel(id)))
  daemon.command('stop [id] [request]').description('Decline a retry or shut down the idle daemon.')
    .action(async (id?: string, request?: string) => {
      if (id && !request) throw new NimbaError('REQUEST_REQUIRED', 'Supply both the run ID and the pending request ID.')
      const daemon = await connect(false)
      if (id && request) return printJson(await daemon.decide(id, request, 'stop'))
      await daemon.shutdown()
      printJson({ running: false })
    })
}
