import { randomUUID } from 'node:crypto'
import type { Connection } from '@salesforce/core'
import { NimbaError } from '../src/errors.js'
import type { RequestGuard } from '../src/salesforce/guards.js'
import { Org } from '../src/salesforce/org.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { transaction, type Database, type Queryable } from './database.js'
import { connect, exchangeCode, openOrg, refreshTokens, revokeTokens, seal, signupApp, tokenOwner, unseal, type App } from './salesforce.js'
import { untilUnused } from './sessions.js'

/** What only the worker holds: the app's secret and the key that opens saved tokens. */
export type Vault = { app: App; key: Buffer }

/** The app that got a connection its token. Only the same one can refresh it. */
type AppName = 'site' | 'signup'
const appNamed = ({ app }: Vault, name: AppName) => name === 'site' ? app : signupApp(app)

/** Finish one sign-in: trade the code the browser brought back for a connection. False when none is waiting. */
export async function finishSignIn(db: Database, vault: Vault): Promise<boolean> {
  // Taking the code removes it, because Salesforce accepts it once.
  const { rows: [signIn] } = await db.query<{ token_hash: Buffer; code: string; verifier: string; login: string }>(`
    with next as (
      select token_hash, code, verifier, login from sessions where code is not null and expires_at > now()
      limit 1 for update skip locked)
    update sessions set code = null from next where sessions.token_hash = next.token_hash returning next.*`)
  if (!signIn) return false
  try {
    await saveConnection(db, vault, 'site', signIn, (client, id) =>
      client.query(`update sessions set connection_id = $2, expires_at = ${untilUnused} where token_hash = $1`, [signIn.token_hash, id]))
  } catch (error) {
    const message = error instanceof NimbaError ? error.message : 'This site could not read your org after you signed in. Try again.'
    if (!(error instanceof NimbaError)) console.error('A sign-in failed.', error)
    await db.query('update sessions set error = $2 where token_hash = $1', [signIn.token_hash, message])
  }
  return true
}

type Organization = { Name: string; IsSandbox: boolean; TrialExpirationDate: string | null; NamespacePrefix: string | null }

/**
 * Trade a code for a token, read who it belongs to, and save the connection. `use` runs in the same
 * transaction, and points something at the connection so that it is kept.
 */
export async function saveConnection(db: Database, vault: Vault, appName: AppName, { login, code, verifier }: { login: string; code: string; verifier?: string },
  use: (db: Queryable, id: string, org: Org) => Promise<unknown>): Promise<void> {
  const tokens = await exchangeCode(appNamed(vault, appName), login, code, verifier)
  try {
    const refreshToken = tokens.refresh_token
    if (!refreshToken) throw new NimbaError('NO_REFRESH_TOKEN', 'Salesforce did not let this site keep working after you leave, which an install needs. Tell the publisher who sent you the link.')
    const { orgId, userId } = tokenOwner(tokens)
    const connection = await connect(tokens)
    const [organization, user, admin] = await Promise.all([
      connection.singleRecordQuery<Organization>('SELECT Name, IsSandbox, TrialExpirationDate, NamespacePrefix FROM Organization'),
      connection.singleRecordQuery<{ Username: string }>(`SELECT Username FROM User WHERE Id = '${userId}'`),
      // A profile counts too: Salesforce gives each one a permission set.
      connection.query(`SELECT Id FROM PermissionSetAssignment WHERE AssigneeId = '${userId}' AND PermissionSet.PermissionsModifyAllData = true LIMIT 1`),
    ])
    const kind: OrgKind = !organization.IsSandbox ? 'production' : organization.TrialExpirationDate ? 'scratch' : 'sandbox'
    const id = randomUUID()
    await transaction(db, async client => {
      await client.query(`
        insert into org_connections (id, org_id, org_name, org_kind, namespace, username, login, instance_url, app, administers, sealed_refresh_token)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, orgId, organization.Name, kind, organization.NamespacePrefix, user.Username, login, tokens.instance_url, appName, admin.totalSize > 0, seal(vault.key, id, refreshToken)])
      await use(client, id, Org.over(connection, { orgId, username: user.Username, kind }, organization.NamespacePrefix))
    })
  } catch (error) {
    // Nothing saved this token, so nothing else would revoke it.
    await revokeTokens(tokens).catch(cause => console.error('The token of a failed sign-in is not revoked.', cause))
    throw error
  }
}

type ConnectionRow = { org_id: string; org_kind: OrgKind; namespace: string | null; username: string; login: string; app: AppName; sealed_refresh_token: Buffer }

/** Open the org of a saved connection, with a fresh access token. */
export async function openConnection(db: Queryable, vault: Vault, id: string, guards: RequestGuard[] = []): Promise<Org> {
  const { key } = vault
  const { rows: [row] } = await db.query<ConnectionRow>(
    'select org_id, org_kind, namespace, username, login, app, sealed_refresh_token from org_connections where id = $1', [id])
  if (!row) throw new Error(`Connection ${id} is gone.`)
  const tokens = await refreshTokens(appNamed(vault, row.app), row.login, unseal(key, id, row.sealed_refresh_token))
  if (tokens.refresh_token) await db.query('update org_connections set sealed_refresh_token = $2 where id = $1', [id, seal(key, id, tokens.refresh_token)])
  return openOrg(tokens, { orgId: row.org_id, username: row.username, kind: row.org_kind }, row.namespace, guards)
}

/** The operator's Dev Hub, which `nimba-publisher use-dev-hub` chose. */
export async function openDevHub(db: Queryable, vault: Vault): Promise<Connection> {
  const { rows: [hub] } = await db.query<{ id: string }>('select id from org_connections where dev_hub')
  if (!hub) throw new NimbaError('NO_DEV_HUB', 'This site has no Dev Hub.')
  return (await openConnection(db, vault, hub.id)).connection
}

/** An SQL condition: nothing needs the connection `c` any more. */
const unused = `not c.dev_hub and not exists (select from sessions where connection_id = c.id)
  and not exists (select from installs where connection_id = c.id and status in ('active', 'waiting'))
  and not exists (select from scratch_orgs where connection_id = c.id and installs and status = 'ready')`

/**
 * Delete expired sessions, and each connection that nothing needs. A connection that Salesforce does
 * not revoke stays for the next turn, for a week after its sign-in. Its org may no longer exist.
 */
export async function forgetUnused(db: Database, vault: Vault): Promise<void> {
  await db.query('delete from sessions where expires_at <= now()')
  const { rows } = await db.query<{ id: string }>(`select id from org_connections c where ${unused}`)
  for (const { id } of rows) {
    await transaction(db, client => forget(client, vault, id)).catch(error => console.error(`Connection ${id} is not revoked yet.`, error))
  }
}

/** The lock keeps an install from starting on the connection while Salesforce revokes its token. */
async function forget(db: Queryable, vault: Vault, id: string): Promise<void> {
  const { rows: [row] } = await db.query<Pick<ConnectionRow, 'login' | 'app' | 'sealed_refresh_token'> & { give_up: boolean }>(`
    select login, app, sealed_refresh_token, signed_in_at < now() - interval '7 days' as give_up
    from org_connections c where id = $1 and ${unused} for update skip locked`, [id])
  if (!row) return
  try {
    const refreshToken = unseal(vault.key, id, row.sealed_refresh_token)
    await revokeTokens({ refresh_token: refreshToken, ...await refreshTokens(appNamed(vault, row.app), row.login, refreshToken) })
  } catch (error) {
    const refused = error instanceof NimbaError && error.code === 'SIGN_IN_REFUSED'
    if (!row.give_up && !refused) throw error
    // Salesforce refuses a token that is already revoked, so there is nothing left to do.
    if (!refused) console.error(`Connection ${id} is deleted, and its token was never revoked.`, error)
  }
  await db.query('delete from org_connections where id = $1', [id])
}
