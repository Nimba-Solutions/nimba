import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { lockAnswers, records, type Received } from '../server.js'

export type Person = { orgId: string; userId: string; username: string; administers: boolean }
export const clientSecret = 'the-client-secret'

/**
 * A local server standing in for Salesforce's login and one or more orgs. It checks the code, the
 * PKCE proof and the client secret, and answers other requests with `reply`.
 */
export async function startSalesforce(reply: (request: Received) => unknown) {
  const codes = new Map<string, { person: Person; challenge?: string }>()
  const refresh = new Map<string, Person>()
  const access = new Map<string, Person>()
  const sessions = new Map<string, { refresh: string }>()
  const locks = new Map<string, ReturnType<typeof lockAnswers>>()
  const state = { reply, writes: 0, refreshTokens: refresh }

  function token(form: URLSearchParams) {
    const grant = codes.get(form.get('code') ?? '')
    codes.delete(form.get('code') ?? '')
    const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
    const person = grant ? (!grant.challenge || grant.challenge === proof) && grant.person : refresh.get(form.get('refresh_token') ?? '')
    // Salesforce's own app has no secret, and nobody else's app may be sent one of ours.
    const secret = form.get('client_id') === 'PlatformCLI' ? null : clientSecret
    if (!person || form.get('client_secret') !== secret) return undefined
    const tokens = { access: `${person.orgId}!${randomUUID().replaceAll('-', '')}`, refresh: randomUUID() }
    access.set(tokens.access, person)
    // Salesforce replaces the refresh token on each use. An old one still gives tokens, but only the newest can be revoked.
    const old = form.get('refresh_token') ?? tokens.refresh
    const session = sessions.get(old) ?? { refresh: old }
    session.refresh = tokens.refresh
    sessions.set(old, session).set(tokens.refresh, session)
    refresh.set(tokens.refresh, person)
    return { access_token: tokens.access, instance_url: url, id: `https://login.salesforce.com/id/${person.orgId}/${person.userId}`,
      refresh_token: tokens.refresh }
  }

  async function answer(request: Received, person: Person | undefined): Promise<unknown> {
    if (request.path === '/services/data') return [{ version: '64.0' }]
    if (!person) return undefined
    if (request.soql?.includes('FROM Organization')) return records({ Name: `Company of ${person.username}`, IsSandbox: true, TrialExpirationDate: '2027-01-01', NamespacePrefix: null })
    if (request.soql?.includes('Username FROM User WHERE Id')) return records({ Username: person.username })
    if (request.soql?.includes('PermissionsModifyAllData')) return records(...person.administers ? [{ Id: '0Pa' }] : [])
    if (!locks.has(person.orgId)) locks.set(person.orgId, lockAnswers())
    const aboutLock = locks.get(person.orgId)!.answer(request)
    if (aboutLock) return aboutLock
    if (request.method !== 'GET' || request.path.endsWith('/executeAnonymous')) state.writes++
    return state.reply(request)
  }

  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const { pathname: path, searchParams } = new URL(request.url!, url)
    if (path === '/services/oauth2/revoke') {
      // The login page only points to the org, as Salesforce does for scratch orgs.
      if (request.headers.host === new URL(loginUrl).host) return void response.writeHead(302, { location: `${url}${path}` }).end()
      const token = new URLSearchParams(text).get('token') ?? ''
      const session = sessions.get(token)
      if (!session || !refresh.has(token) || session.refresh !== token) return void response.writeHead(400).end()
      for (const old of refresh.keys()) if (sessions.get(old) === session) refresh.delete(old)
      return void response.writeHead(200).end()
    }
    const oauth = path === '/services/oauth2/token'
    const soql = searchParams.get('q') ?? undefined
    const apex = searchParams.get('anonymousBody') ?? undefined
    const result = oauth ? token(new URLSearchParams(text))
      : await answer({ method: request.method!, path, ...soql && { soql }, ...apex && { apex }, ...text && { body: JSON.parse(text) } },
        access.get(request.headers.authorization?.replace('Bearer ', '') ?? ''))
    if (result === undefined && !oauth) return void response.socket!.destroy()
    if (result instanceof Response) return void response.writeHead(result.status, { 'content-type': 'application/json' }).end(await result.text())
    response.writeHead(result ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(result ?? { error: 'invalid_grant' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}`
  const loginUrl = `http://localhost:${port}`

  return Object.assign(state, {
    url,
    loginUrl,
    /** The person signs in at the page the website sent them to. Returns where Salesforce sends the browser next. */
    signIn(page: string, person: Person): string {
      const query = new URL(page).searchParams
      if (query.get('code_challenge_method') !== 'S256') throw new Error('The sign-in has no PKCE challenge.')
      const code = randomUUID()
      codes.set(code, { person, challenge: query.get('code_challenge')! })
      return `${query.get('redirect_uri')}?${new URLSearchParams({ code, state: query.get('state')! })}`
    },
    /** The code that a Dev Hub gives for a scratch org it made. */
    signUp(person: Person): string {
      const code = randomUUID()
      codes.set(code, { person })
      return code
    },
    async stop() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  })
}
