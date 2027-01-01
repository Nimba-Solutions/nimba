import { createHash, randomBytes } from 'node:crypto'
import type { OrgKind } from '../src/salesforce/requests.js'
import type { Queryable } from './database.js'
import { salesforceLogin, type LoginUrl } from './salesforce.js'

export type SignedIn = { id: string; org_id: string; org_name: string; org_kind: OrgKind; username: string; administers: boolean; instance_url: string
  /** This site made the org for the visitor. */
  made_here: boolean }
/**
 * Where a browser stands. `pending` lasts until the worker has answered, and `creating` until its scratch org is ready.
 * `refused` is about a sign-in, and `not-created` about a scratch org.
 */
export type Session = { state: 'none' } | { state: 'pending' } | { state: 'creating' } | { state: 'not-created'; message: string } | { state: 'refused'; message: string; /** Where to install the app that the org does not have. */ app_url?: string } | { state: 'signed-in'; connection: SignedIn }

/** The website's half of the app: enough to send an admin to Salesforce, and no secret. */
export type SignInApp = { clientId: string; redirectUri: string; loginUrl: LoginUrl }

export const random = () => randomBytes(32).toString('base64url')
export const sha256 = (text: string) => createHash('sha256').update(text).digest()

/** Start a sign-in. The browser keeps `token` in its cookie and goes to `url`. */
export async function startSignIn(db: Queryable, app: SignInApp, login: string, returnTo: string): Promise<{ token: string; url: string }> {
  const [token, state, verifier] = [random(), random(), random()]
  await db.query(`insert into sessions (token_hash, state, verifier, login, return_to, expires_at)
    values ($1, $2, $3, $4, $5, now() + interval '10 minutes')`, [sha256(token), state, verifier, login, returnTo])
  const query = new URLSearchParams({
    response_type: 'code', client_id: app.clientId, redirect_uri: app.redirectUri, scope: 'api refresh_token', state,
    code_challenge: sha256(verifier).toString('base64url'), code_challenge_method: 'S256', prompt: 'login',
  })
  return { token, url: `${app.loginUrl(login)}/services/oauth2/authorize?${query}` }
}

/** Leave Salesforce's answer for the worker. It counts once, and only in the browser that started the sign-in. */
export async function acceptAnswer(db: Queryable, token: string, answer: { state: string; code: string | null; error: string | null }): Promise<string | undefined> {
  const { rows: [session] } = await db.query<{ return_to: string }>(`
    update sessions set state = null, code = $3, error = $4, app_missing = $5
    where token_hash = $1 and state = $2 and expires_at > now() returning return_to`,
  [sha256(token), answer.state, answer.code, answer.code ? null : 'Salesforce did not sign you in. Try again. If this happens again, tell the publisher who sent you the link.', answer.error === 'OAUTH_EC_APP_NOT_FOUND'])
  return session?.return_to
}

/** An SQL value: when a session that is used now would end. */
export const untilUnused = "now() + interval '30 minutes'"

/** Read a session, and keep it for as long as it is used. */
export async function readSession(db: Queryable, token: string): Promise<Session> {
  const { rows: [row] } = await db.query<{ error: string | null; app_missing: boolean; login: string; sign_in_package: string | null; scratch_org: string | null; ending: boolean } & (SignedIn | { id: null })>(`
    select error, app_missing, sessions.login, (select sign_in_package from site), scratch_org, scratch_org is null and expires_at < least(ends_at, ${untilUnused}) - interval '1 minute' as ending,
      c.id, org_id, org_name, org_kind, username, administers, instance_url, app = 'signup' as made_here
    from sessions left join org_connections c on c.id = connection_id
    where token_hash = $1 and expires_at > now()`, [sha256(token)])
  if (!row) return { state: 'none' }
  const { error, app_missing: appMissing, login, sign_in_package: appPackage, scratch_org: scratchOrg, ending, ...connection } = row
  if (appMissing) {
    return appPackage ? { state: 'refused', message: "This site's sign-in app is not installed in your org. Install it for all users, then sign in here again.", app_url: `${salesforceLogin(login)}/packaging/installPackage.apexp?p0=${appPackage}` }
      : { state: 'refused', message: "This site's sign-in app is not installed in your org. Ask the publisher who sent you the link how to install it." }
  }
  if (error) return { state: scratchOrg ? 'not-created' : 'refused', message: error }
  if (connection.id === null) return { state: scratchOrg ? 'creating' : 'pending' }
  if (ending) await db.query(`update sessions set expires_at = least(ends_at, ${untilUnused}) where token_hash = $1`, [sha256(token)])
  return { state: 'signed-in', connection }
}

/** End a session, and the checks it was waiting for. */
export async function endSession(db: Queryable, token: string): Promise<void> {
  await db.query(`
    with ended as (delete from sessions where token_hash = $1 returning connection_id)
    delete from preflights using ended where preflights.connection_id = ended.connection_id and findings is null`, [sha256(token)])
}
