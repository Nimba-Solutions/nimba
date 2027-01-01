import { randomUUID } from 'node:crypto'
import { DatabaseError } from 'pg'
import { NimbaError } from '../src/errors.js'
import type { InstallEvent, InstallLog } from '../src/publisher/log.js'
import type { Database, Queryable } from './database.js'
import { passed } from './preflights.js'

export type InstallStatus = 'active' | 'waiting' | 'done' | 'failed' | 'cancelled'
export type InstallRow = {
  id: string; release_digest: string; org_id: string; status: InstallStatus; message: string | null; running: boolean
  cancel_requested: boolean; share_id: string | null
  /** The steps and flows that a check hid in this org. */
  hidden: string[]
}
/** One worker's right to run one install. It ends unless the worker keeps renewing it. */
export type Claim = { id: string; lease: string; release_digest: string; connection_id: string; cancel_requested: boolean }

const leaseTime = "interval '30 seconds'"
/** How often a worker renews: several times within a lease, so one slow query does not lose it. */
export const renewEvery = 8_000

/**
 * The log of one install. Every append renews the lease in the same statement, and fails if the lease is
 * gone. It also learns whether the admin has asked to cancel, so no later step starts.
 */
export function installLog(db: Queryable, id: string, lease: string, onCancel?: () => void): InstallLog {
  return {
    read: () => readEvents(db, id),
    async append(event) {
      const { rows: [held] } = await db.query<{ cancel_requested: boolean }>(`
        with held as (
          update installs set lease_until = clock_timestamp() + ${leaseTime}
          where id = $1 and lease = $2 and lease_until > clock_timestamp() returning id, cancel_requested),
        saved as (insert into install_events (install_id, event) select id, $3 from held)
        select cancel_requested from held`, [id, lease, event])
      if (!held) throw leaseLost()
      if (held.cancel_requested) onCancel?.()
    },
  }
}

const leaseLost = () => new NimbaError('LEASE_LOST', 'Another worker may have taken over this install.')

export async function readEvents(db: Queryable, id: string): Promise<InstallEvent[]> {
  const { rows } = await db.query<{ event: InstallEvent }>('select event from install_events where install_id = $1 order by id', [id])
  return rows.map(row => row.event)
}

/** Take the oldest active install that no worker holds. */
export async function claimInstall(db: Queryable): Promise<Claim | undefined> {
  const { rows: [claim] } = await db.query<Claim>(`
    update installs set lease = $1, lease_until = clock_timestamp() + ${leaseTime}, started_at = coalesce(started_at, now())
    where id = (
      select id from installs where status = 'active' and (lease is null or lease_until <= clock_timestamp())
      order by created_at limit 1 for update skip locked)
    returning id, lease, release_digest, connection_id, cancel_requested`, [randomUUID()])
  return claim
}

export async function renewLease(db: Queryable, { id, lease }: Claim): Promise<void> {
  const { rowCount } = await db.query(`
    update installs set lease_until = clock_timestamp() + ${leaseTime}
    where id = $1 and lease = $2 and lease_until > clock_timestamp()`, [id, lease])
  if (!rowCount) throw leaseLost()
}

/** Let go of an install. An install left `active` is free for the next worker. */
export async function letGo(db: Queryable, { id, lease }: Claim, status: InstallStatus, message?: string): Promise<void> {
  const { rowCount } = await db.query(`
    update installs set status = $3, message = $4, lease = null, lease_until = null,
      finished_at = case when $3 in ('done', 'failed', 'cancelled') then now() end
    where id = $1 and lease = $2`, [id, lease, status, message])
  if (!rowCount) throw leaseLost()
}

type Requester = { id: string; org_id: string }
/** What the admin saw and chose. The install starts only if it is still true. */
export type Consent = {
  /** The ID of the checks. */
  check: string
  /** The warnings of those checks were accepted. */
  warned?: boolean
  /** The SHA-256 of the agreement that was accepted, in hex. */
  agreed?: string
  /** The optional steps to install without. */
  leftOut?: string[]
}

/**
 * Start installing a release. An install of it that is in progress or did not finish is returned
 * instead, because a new one would repeat its finished steps. Undefined when the release's checks have
 * not passed in this org recently, or something that the admin has to accept is missing.
 */
export async function requestInstall(db: Database, digest: string, connection: Requester, { check, warned = false, agreed = '', leftOut = [] }: Consent): Promise<string | undefined> {
  const last = await lastInstall(db, digest, connection.org_id)
  if (last && last.status !== 'done') return last.id
  const { rows: [queue] } = await db.query<{ full: boolean }>(
    "select count(*) >= (select longest_queue from site) as full from installs where status = 'active' and lease is null")
  if (queue!.full) throw new NimbaError('SITE_BUSY', 'Too many installs are waiting on this site.')
  return oneAtATime(db, digest, connection.org_id, async () => {
    const { rows: [started] } = await db.query<{ id: string }>(`
      with started as (
        insert into installs (id, release_digest, org_id, connection_id, agreement, warnings, hidden)
        select $1, release_digest, c.org_id, c.id, agreement, warnings, hidden
        from preflights f join org_connections c on c.id = connection_id join releases on digest = release_digest join products p on p.slug = product,
          lateral (select coalesce(array_agg(finding->>'message') filter (where finding->>'action' = 'warn'), '{}') as warnings,
            coalesce(array_agg(finding->>'path') filter (where finding->>'action' = 'hide'), '{}') as hidden from jsonb_array_elements(findings) finding) found
        where f.id::text = $3 and release_digest = $2 and connection_id = $4 and ${passed} and may_install(digest, c.id)
          and (warnings = '{}' or $5) and (agreement is null or encode(sha256(convert_to(agreement, 'UTF8')), 'hex') = $6)
        returning id),
      choice as (insert into install_events (install_id, event) select id, $7 from started where $8)
      select id from started`,
    [randomUUID(), digest, check, connection.id, warned, agreed, { type: 'left-out', steps: leftOut } satisfies InstallEvent, leftOut.length > 0])
    return started?.id
  })
}

/** Continue a failed or cancelled install after its last finished step. Any other install stays as it is. */
export function continueInstall(db: Database, { id, release_digest }: Pick<InstallRow, 'id' | 'release_digest'>, connection: Requester): Promise<string> {
  return oneAtATime(db, release_digest, connection.org_id, async () => {
    await db.query(`
      update installs set status = 'active', message = null, cancel_requested = false, finished_at = null, connection_id = c.id
      from org_connections c where installs.id = $1 and c.id = $2 and status in ('failed', 'cancelled') and may_install(release_digest, c.id)`,
    [id, connection.id])
    return id
  })
}

/** Cancel an install. A step in progress finishes first, because Salesforce cannot undo half of one. */
export async function cancelInstall(db: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await db.query(`
    update installs set cancel_requested = true, status = case when free then 'cancelled' else status end, finished_at = case when free then now() end,
      lease = case when free then null else lease end, lease_until = case when free then null else lease_until end
    from (select lease is null or lease_until <= clock_timestamp() as free from installs where id = $1 for update) held
    where id = $1 and status = 'active'`, [id])
  return rowCount === 1
}

/** Make a link that shows an install to people outside its org, or end the one it has. */
export async function shareInstall(db: Queryable, id: string, share: boolean): Promise<void> {
  await db.query('update installs set share_id = case when $2 then coalesce(share_id, $3) end where id = $1', [id, share, randomUUID()])
}

/** Make an install active, unless the org is busy. The unique index lets only one through when two people click at once. */
async function oneAtATime<T>(db: Database, digest: string, orgId: string, start: () => Promise<T>): Promise<T | string> {
  try {
    return await start()
  } catch (error) {
    const winner = error instanceof DatabaseError && error.constraint === 'one_install_in_an_org' ? await installInProgress(db, orgId) : undefined
    if (!winner) throw error
    return sameRelease(winner, digest)
  }
}

function sameRelease(install: InstallRow, digest: string): string {
  if (install.release_digest === digest) return install.id
  throw new NimbaError('ORG_BUSY', install.status === 'waiting'
    ? 'Another install in this org is paused until its publisher has checked a step.' : 'Another release is being installed in this org.')
}

const columns = 'id, release_digest, org_id, status, message, lease is not null as running, cancel_requested, share_id, hidden'

export async function installInProgress(db: Queryable, orgId: string): Promise<InstallRow | undefined> {
  const { rows: [install] } = await db.query<InstallRow>(
    `select ${columns} from installs where org_id = $1 and status in ('active', 'waiting')`, [orgId])
  return install
}

/** An install, only if it belongs to this org. */
export async function findInstall(db: Queryable, id: string, orgId: string): Promise<InstallRow | undefined> {
  const { rows: [install] } = await db.query<InstallRow>(`select ${columns} from installs where id = $1 and org_id = $2`, [id, orgId])
  return install
}

/** The install behind a link that an admin shared. */
export async function findShared(db: Queryable, shareId: string): Promise<InstallRow | undefined> {
  const { rows: [install] } = await db.query<InstallRow>(`select ${columns} from installs where share_id = $1`, [shareId])
  return install
}

/** The last install of a release in an org. */
export async function lastInstall(db: Queryable, digest: string, orgId: string): Promise<InstallRow | undefined> {
  const { rows: [install] } = await db.query<InstallRow>(
    `select ${columns} from installs where release_digest = $1 and org_id = $2 order by created_at desc limit 1`, [digest, orgId])
  return install
}
