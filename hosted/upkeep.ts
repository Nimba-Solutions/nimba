import { forgetUnused, type Vault } from './connections.js'
import type { Database, Queryable } from './database.js'
import { forgetAttempts } from './limits.js'

/** Say that this worker is alive. */
export const showAlive = (db: Queryable, worker: string) =>
  db.query('insert into workers (id) values ($1) on conflict (id) do update set seen_at = now()', [worker])

/** Delete what nobody needs any more. Every worker does this each minute. */
export async function cleanUp(db: Database, vault: Vault): Promise<void> {
  await forgetUnused(db, vault)
  await forgetAttempts(db)
  await db.query("delete from workers where seen_at < now() - interval '1 day'")
  // An operator can still see for a month why a token stopped working.
  await db.query("delete from api_tokens where expires_at < now() - interval '30 days'")
  await db.query("update scratch_orgs set status = 'deleted' where status = 'ready' and expires_at <= now()")
  await forgetDetails(db)
}

/** Delete what an old install says about the customer's org, and keep that it happened. */
export async function forgetDetails(db: Database): Promise<void> {
  const old = `select id from installs, site where finished_at < now() - make_interval(days => log_days)`
  await db.query(`delete from step_logs where install_id in (${old})`)
  await db.query(`update install_events set event = event - 'data' where install_id in (${old}) and event ? 'data'`)
  await db.query(`update install_events set event = event || '{"message":""}' where install_id in (${old}) and event->>'message' <> ''`)
  await db.query(`update installs set message = '' where id in (${old}) and message <> ''`)
}

export type Health = { database: boolean; worker: boolean }

/** Whether the site can do its work: it reaches the database, and a worker has been alive in the last minute. */
export async function readHealth(db: Queryable): Promise<Health> {
  const { rows: [row] } = await db.query<{ worker: boolean }>("select exists (select from workers where seen_at > now() - interval '1 minute') as worker")
    .catch(() => ({ rows: [] }))
  return { database: row !== undefined, worker: row?.worker ?? false }
}

/** Numbers for Prometheus. */
export async function readMetrics(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ name: string; label: string; value: string }>(`
    select 'nimba_installs' as name, format('{status="%s"}', status) as label, count(*) as value from installs group by status
    union all select 'nimba_installs_queued', '', count(*) from installs where status = 'active' and lease is null
    union all select 'nimba_install_queue_seconds', '', coalesce(extract(epoch from now() - min(created_at)), 0)::int from installs where status = 'active' and started_at is null
    union all select 'nimba_checks_queued', '', count(*) from preflights where findings is null
    union all select 'nimba_scratch_orgs', format('{status="%s"}', status), count(*) from scratch_orgs group by status
    union all select 'nimba_org_connections', '', count(*) from org_connections
    union all select 'nimba_workers', '', count(*) from workers where seen_at > now() - interval '1 minute'`)
  const names = [...new Set(rows.map(row => row.name))]
  return names.map(name => `# TYPE ${name} gauge\n${rows.filter(row => row.name === name).map(({ label, value }) => `${name}${label} ${value}\n`).join('')}`).join('')
}
