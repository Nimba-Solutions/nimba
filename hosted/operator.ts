import { randomUUID } from 'node:crypto'
import { TaskRegistry } from '@db-lyon/flowkit'
import { NimbaError } from '../src/errors.js'
import { Install } from '../src/publisher/install.js'
import { openRelease } from '../src/publisher/release.js'
import { transaction, type Database, type Queryable } from './database.js'
import { installLog, letGo, type Claim } from './installs.js'
import { readRecord, type Row } from './records.js'
import { readStepLogs } from './step-logs.js'

/** Record what the operator found in the org about a step that stopped partway, and let the install go on. */
export async function settleInstall(db: Database, id: string, step: string, decision: { done: boolean; reason: string }): Promise<void> {
  await transaction(db, async client => {
    const { rows: [claim] } = await client.query<Claim & { directory: string }>(`
      update installs set status = 'active', lease = $2, lease_until = clock_timestamp() + interval '30 seconds'
      from releases where installs.id = $1 and status = 'waiting' and digest = release_digest
      returning installs.id, lease, release_digest, connection_id, cancel_requested, directory`, [id, randomUUID()])
    if (!claim) throw new NimbaError('NOT_WAITING', `Install ${id} is not waiting for a decision.`)
    const install = new Install(await openRelease(claim.directory), installLog(client, id, claim.lease), new TaskRegistry())
    await install.settle(step, decision)
    await letGo(client, claim, 'active')
  })
}

/** An install with its whole history: what an operator needs to help a customer. */
export async function readInstall(db: Queryable, id: string): Promise<{ install: Row; events: { at: Date; event: Row }[]; logs: Map<string, string> }> {
  const install = await readRecord(db, `installs/${id}`)
  const { rows: events } = await db.query<{ at: Date; event: Row }>('select at, event from install_events where install_id = $1 order by id', [id])
  return { install, events, logs: await readStepLogs(db, id) }
}

/** Make scratch orgs in the org that this user is signed in to. The site stays signed in to it. */
export async function useDevHub(db: Database, username: string): Promise<void> {
  await transaction(db, async client => {
    await client.query('update org_connections set dev_hub = false where dev_hub')
    const { rowCount } = await client.query(`
      update org_connections set dev_hub = true where id = (
        select id from org_connections where username = $1 and app = 'site' order by signed_in_at desc limit 1)`, [username])
    if (!rowCount) throw new NimbaError('NOT_SIGNED_IN', `${username} is not signed in to this site. Sign in on the page of any release, and run this again.`)
  })
}
