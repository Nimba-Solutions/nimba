import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { AuthInfo, Connection } from '@salesforce/core'
import { z } from 'zod'
import { NimbaError } from '../src/errors.js'
import type { RequestGuard } from '../src/salesforce/guards.js'
import { Org } from '../src/salesforce/org.js'
import type { OrgIdentity } from '../src/salesforce/requests.js'

/** Gives the address of a login: `production`, `sandbox`, or a My Domain such as `acme.my.salesforce.com`. */
export type LoginUrl = (login: string) => string

export function salesforceLogin(login: string): string {
  if (login === 'production') return 'https://login.salesforce.com'
  if (login === 'sandbox') return 'https://test.salesforce.com'
  if (myDomain(login) !== login) throw new Error(`${login} is not a Salesforce login.`)
  return `https://${login}`
}

/**
 * The My Domain in what an admin typed, or copied from the address bar of their org. It must be
 * Salesforce's own, because the worker sends the client secret to it.
 */
export function myDomain(text: string): string | undefined {
  const [, name] = /^(?:https:\/\/)?((?:[a-z0-9-]+\.)+)(?:my\.salesforce|my\.salesforce-setup|lightning\.force)\.com(?:\/|$)/.exec(text.trim().toLowerCase()) ?? []
  return name && `${name}my.salesforce.com`
}

/** The External Client App. The worker alone holds its secret, so a code is useless to anyone else. */
export type App = { clientId: string; clientSecret?: string; redirectUri: string; loginUrl: LoginUrl }

/**
 * The app that gives this site a login to a scratch org it made. An External Client App cannot be copied
 * into a new org, so this is Salesforce's own, which the Salesforce CLI uses too. It has no secret.
 */
export const signupApp = ({ loginUrl }: App): App => ({ clientId: 'PlatformCLI', redirectUri: 'http://localhost:1717/OauthRedirect', loginUrl })

const TokenSchema = z.object({
  access_token: z.string(), instance_url: z.url(),
  /** Ends in `/<org ID>/<user ID>`. */
  id: z.url(),
  /** Salesforce can replace it on each refresh, and then revokes only the newest. */
  refresh_token: z.string().optional(),
})
export type Tokens = z.infer<typeof TokenSchema>

export const exchangeCode = (app: App, login: string, code: string, verifier?: string) =>
  requestTokens(app, login, { grant_type: 'authorization_code', code, ...verifier && { code_verifier: verifier }, redirect_uri: app.redirectUri })
export const refreshTokens = (app: App, login: string, refreshToken: string) =>
  requestTokens(app, login, { grant_type: 'refresh_token', refresh_token: refreshToken })

/**
 * Make Salesforce forget a refresh token, the ones before it and their access tokens. The org itself has to
 * be asked, because the login page answers with a redirect and revokes nothing.
 */
export async function revokeTokens({ instance_url: instanceUrl, refresh_token: token }: Tokens): Promise<void> {
  if (!token) return
  const response = await post(instanceUrl, 'revoke', { token })
  if (!response.ok) throw new Error(`Salesforce answered ${response.status} when asked to revoke a token.`)
}

/**
 * Follows no redirect, which could take the client secret to another site. A refresh has no time limit: if Salesforce
 * replaced the token and the answer were lost, sending the old token again would revoke both.
 */
const post = (origin: string, action: 'token' | 'revoke', form: Record<string, string>) =>
  fetch(`${origin}/services/oauth2/${action}`, { method: 'POST', redirect: 'manual', ...form.grant_type !== 'refresh_token' && { signal: AbortSignal.timeout(30_000) }, body: new URLSearchParams(form) })

async function requestTokens(app: App, login: string, grant: Record<string, string>): Promise<Tokens> {
  const response = await post(app.loginUrl(login), 'token', { client_id: app.clientId, ...app.clientSecret && { client_secret: app.clientSecret }, ...grant })
  if (response.ok) return TokenSchema.parse(await response.json())
  if (response.status >= 500) throw new NimbaError('SALESFORCE_UNAVAILABLE', 'Salesforce did not answer the sign-in request. Try again.')
  const { error } = z.object({ error: z.string() }).catch({ error: `status ${response.status}` }).parse(await response.json().catch(() => undefined))
  // Anything else is about the app, such as a wrong secret, and signing in again cannot help.
  if (error !== 'invalid_grant') throw new Error(`Salesforce refused the app's request for tokens: ${error}.`)
  throw new NimbaError('SIGN_IN_REFUSED', grant.grant_type === 'refresh_token' ? 'Salesforce no longer accepts this sign-in. Sign out, then sign in again.'
    : 'Salesforce did not accept this sign-in. Try again.')
}

/** The org and user a token belongs to. */
export function tokenOwner({ id }: Tokens): { orgId: string; userId: string } {
  const [orgId, userId] = new URL(id).pathname.split('/').slice(-2)
  if (!/^00D\w{15}$/.test(orgId ?? '') || !/^005\w{15}$/.test(userId ?? '')) throw new Error('Salesforce sent an identity Nimba cannot read.')
  return { orgId: orgId!, userId: userId! }
}

/**
 * A connection that lives in memory. The Salesforce library saves every login in the home folder,
 * except one whose username is an access token of the `00D...!...` kind.
 */
export async function connect({ access_token: token, instance_url: instanceUrl }: Tokens): Promise<Connection> {
  if (!/^00D\w{12,15}![.\w]+$/.test(token)) throw new NimbaError('TOKEN_KIND', "This site's sign-in app is not set up correctly. Tell the publisher who sent you the link that it must not issue JWT access tokens.")
  return Connection.create({ authInfo: await AuthInfo.create({ username: token, accessTokenOptions: { instanceUrl } }) })
}

export async function openOrg(tokens: Tokens, identity: OrgIdentity, namespace: string | null, guards: RequestGuard[]): Promise<Org> {
  if (tokenOwner(tokens).orgId !== identity.orgId) throw new Error('The token belongs to another org.')
  return Org.over(await connect(tokens), identity, namespace, guards)
}

/** AES-256-GCM. `owner` is the row the token belongs to, so a sealed token copied to another row does not open. */
export function seal(key: Buffer, owner: string, token: string): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(owner))
  const sealed = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), sealed])
}

export function unseal(key: Buffer, owner: string, sealed: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(owner)).setAuthTag(sealed.subarray(12, 28))
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')
}
