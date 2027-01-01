import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { TaskRegistry } from '@db-lyon/flowkit'
import { ProjectRuns, type RunContext } from '@db-lyon/flowkit/daemon'
import type { Connection } from '@salesforce/core'
import { NimbaError } from '../src/errors.js'
import { Install } from '../src/publisher/install.js'
import { runChecks, type Finding } from '../src/publisher/preflight.js'
import { openRelease, type Release } from '../src/publisher/release.js'
import { journalWrites, type RequestGuard } from '../src/salesforce/guards.js'
import type { Org } from '../src/salesforce/org.js'
import { builtInTasks } from '../src/tasks/index.js'
import { finishSignIn, openConnection, openDevHub, type Vault } from './connections.js'
import type { Database } from './database.js'
import { claimInstall, installLog, letGo, renewEvery, renewLease, type Claim, type InstallStatus } from './installs.js'
import { claimPreflight, savePreflight } from './preflights.js'
import { advanceScratchOrg } from './scratch-org-maker.js'
import { redact, StepLogs } from './step-logs.js'
import { cleanUp, showAlive } from './upkeep.js'

type OpenOrg = (connectionId: string, guards: RequestGuard[]) => Promise<Org>

// PostgreSQL owns the lease and durable journal. Each claim gets a private runner with no listener.
async function claimedJob<T>(work: (ctx: RunContext) => Promise<T>, signal?: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-worker-'))
  try {
    const jobs = new ProjectRuns(directory, {
      root: directory, directory, version: '1',
      async execute() { throw new Error('A worker requires a database claim.') },
    })
    try {
      return await jobs.invoke(work, signal)
    } finally {
      await jobs.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => console.error('Could not remove a worker journal.'))
  }
}

/** Run one waiting install as far as it goes. False when there is none. */
export async function runNextInstall(db: Database, openOrg: OpenOrg, stop: AbortSignal): Promise<boolean> {
  const claim = await claimInstall(db)
  if (!claim) return false
  const started = Date.now()
  const [lost, cancelled] = [new AbortController(), new AbortController()]
  if (claim.cancel_requested) cancelled.abort()
  const renewal = setInterval(() => void renewLease(db, claim).catch(error => lost.abort(error)), renewEvery)
  const end = async (status: InstallStatus, message?: string) => {
    await letGo(db, claim, status, message)
    if (status !== 'active') console.log(JSON.stringify({ event: 'install', id: claim.id, release: claim.release_digest, status, seconds: Math.round((Date.now() - started) / 1000) }))
  }
  try {
    const result = await claimedJob(async ctx => {
      const signals = { stop: AbortSignal.any([stop, cancelled.signal]), signal: ctx.signal }
      const outcome = await runInstall(db, claim, openOrg, signals, () => cancelled.abort())
      if (outcome.state !== 'done') ctx.fail()
      return outcome
    }, lost.signal)
    await end(result.state === 'interrupted' ? 'waiting' : result.state, 'message' in result ? result.message : undefined)
  } catch (error) {
    // Whoever holds the lease now decides what happens next.
    if (lost.signal.aborted || error instanceof NimbaError && error.code === 'LEASE_LOST') return true
    if (error === cancelled.signal.reason) await end('cancelled')
    else if (stop.aborted) await end('active')
    else await end('failed', explain(error, claim))
  } finally {
    clearInterval(renewal)
  }
  return true
}

async function runInstall(db: Database, claim: Claim, openOrg: OpenOrg, signals: { stop: AbortSignal; signal: AbortSignal }, onCancel: () => void) {
  signals.stop.throwIfAborted()
  const release = await publishedRelease(db, claim.release_digest)
  const logs = new StepLogs(db, claim.id, release.directory)
  const install = new Install(release, logs.follow(installLog(db, claim.id, claim.lease, onCancel)), new TaskRegistry().registerClassPaths(builtInTasks))
  const org = await openOrg(claim.connection_id, [journalWrites(install.journal)])
  const result = await install.run(org, { ...signals, logger: logs.logger }).finally(() => logs.save())
  return 'message' in result ? { ...result, message: redact(result.message, release.directory) } : result
}

/** Run one release's checks in the org of an admin who is looking at it. A check that cannot run counts as an error. */
export async function runNextPreflight(db: Database, openOrg: OpenOrg): Promise<boolean> {
  const claim = await claimPreflight(db)
  if (!claim) return false
  const findings = await claimedJob(async ctx => {
    const release = await publishedRelease(db, claim.release_digest)
    const results = await runChecks(release, await openOrg(claim.connection_id, []))
    if (results.some(result => result.action === 'error')) ctx.fail()
    return results
  }).catch((error: unknown): Finding[] => [{ path: '', action: 'error', message: explain(error, claim) }])
  await savePreflight(db, claim.id, findings)
  return true
}

async function publishedRelease(db: Database, digest: string): Promise<Release> {
  const { rows: [row] } = await db.query<{ directory: string }>('select directory from releases where digest = $1', [digest])
  const release = await openRelease(row!.directory)
  if (release.digest !== digest) throw new NimbaError('RELEASE_CHANGED', 'The release is not the one that was published.')
  return release
}

/** The errors that customers can act on. Any other may name the site's own files. */
const forCustomers = ['SIGN_IN_REFUSED', 'SALESFORCE_UNAVAILABLE', 'TOKEN_KIND', 'INSTALL_RUNNING']

/** Say what stopped the work before or between steps. What customers cannot act on goes to the operator's log. */
function explain(error: unknown, { id }: { id: string }): string {
  if (error instanceof NimbaError && forCustomers.includes(error.code)) return error.message
  console.error(`${id} failed.`, error)
  return 'Something went wrong on this site. Tell the publisher who sent you the link.'
}

type Options = {
  installs?: number
  /** How long to wait, in milliseconds, when there is nothing to do. */
  idle?: number
  openHub?: () => Promise<Connection>
}

/** Work until `stop`. The step in progress finishes first, and another worker can continue the rest. */
export async function runWorker(db: Database, vault: Vault, stop: AbortSignal, { installs = 4, idle = 1_000, openHub = () => openDevHub(db, vault) }: Options = {}): Promise<void> {
  const repeat = async (work: () => Promise<boolean>, pause = idle) => {
    while (!stop.aborted) {
      const busy = await work().catch(error => { console.error('The worker will try again.', error); return false })
      if (!busy) await sleep(pause, undefined, { signal: stop }).catch(() => undefined)
    }
  }
  const openOrg: OpenOrg = (id, guards) => openConnection(db, vault, id, guards)
  const id = randomUUID()
  await Promise.all([
    repeat(() => finishSignIn(db, vault)),
    repeat(async () => { await showAlive(db, id); return false }, 10_000),
    repeat(async () => { await cleanUp(db, vault); return false }, 60_000),
    repeat(() => advanceScratchOrg(db, vault, openHub)),
    ...Array.from({ length: installs }, () => repeat(() => runNextInstall(db, openOrg, stop))),
    ...Array.from({ length: installs }, () => repeat(() => runNextPreflight(db, openOrg))),
  ])
}
