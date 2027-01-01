import { randomUUID } from 'node:crypto'
import type { Finding } from '../src/publisher/preflight.js'
import type { Queryable } from './database.js'

/** How long the checks count. After that the org may have changed, so they run again. */
const freshFor = "interval '10 minutes'"

/** An SQL condition: this row's checks are recent and found no error. */
export const passed = `checked_at > now() - ${freshFor} and not findings @> '[{"action":"error"}]'`

/** Ask the worker to check an org that may install the release, unless it has done so recently. `again` asks anyway. */
export async function requestPreflight(db: Queryable, digest: string, connectionId: string, { again = false } = {}): Promise<void> {
  await db.query(`
    insert into preflights as old (id, release_digest, connection_id)
    select $1, $2, id from org_connections where id = $3 and may_install($2, id)
    on conflict (release_digest, connection_id) do update
    set id = excluded.id, requested_at = now(), claimed_until = null, findings = null, checked_at = null
    where old.checked_at is not null and ($4 or old.checked_at <= now() - ${freshFor})`, [randomUUID(), digest, connectionId, again])
}

/** The latest checks of a release in an org. `findings` is null while they run. An admin accepts the warnings of the checks with this ID, and no others. */
export type Preflight = { id: string; findings: Finding[] | null }

export async function readPreflight(db: Queryable, digest: string, connectionId: string): Promise<Preflight | undefined> {
  const { rows: [row] } = await db.query<Preflight>(
    'select id, findings from preflights where release_digest = $1 and connection_id = $2', [digest, connectionId])
  return row
}

export type PreflightClaim = { id: string; release_digest: string; connection_id: string }

/** Take the oldest request. Another worker takes it if this one does not answer in time, which is safe because checks only read. */
export async function claimPreflight(db: Queryable): Promise<PreflightClaim | undefined> {
  const { rows: [claim] } = await db.query<PreflightClaim>(`
    update preflights set claimed_until = now() + interval '2 minutes'
    where id = (
      select id from preflights where findings is null and (claimed_until is null or claimed_until <= now())
      order by requested_at limit 1 for update skip locked)
    returning id, release_digest, connection_id`)
  return claim
}

/** A request that was made again has another ID, so an old answer cannot replace a new one. */
export async function savePreflight(db: Queryable, id: string, findings: Finding[]): Promise<void> {
  await db.query('update preflights set findings = $2, checked_at = now() where id = $1 and findings is null', [id, JSON.stringify(findings)])
}
