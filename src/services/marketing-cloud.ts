import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { isLostConnection, steadyFetch, wasNeverSent } from '../network.js'
import { loginText, readLogin, usualName, writeLogin } from './logins.js'
import { hide } from './redact.js'

const service = 'marketing_cloud'
const isLoopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
/** Secrets and tokens go to these addresses, so they need HTTPS. */
const secureUrl = z.url().refine(text => {
  const url = new URL(text)
  return url.protocol === 'https:' || isLoopback(url)
}, 'needs https')

const App = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1), auth_uri: secureUrl, token_uri: secureUrl, callback_url: z.url() })
/** An installed package of Marketing Cloud, with a web app component. */
export type App = z.infer<typeof App>
const Login = App.extend({ refresh_token: z.string().min(1), rest_instance_url: secureUrl, soap_instance_url: secureUrl })
type Login = z.infer<typeof Login>
const Answer = z.object({
  access_token: z.string().min(1), expires_in: z.number().default(1200), refresh_token: z.string().optional(),
  rest_instance_url: secureUrl.optional(), soap_instance_url: secureUrl.optional(),
})
type Answer = z.infer<typeof Answer>
const UserInfo = z.looseObject({ organization: z.looseObject({ stack_key: z.string() }) })

/** Begin a sign-in. The user opens `address`, signs in, and lands on the callback URL. `finish` takes the address where they landed, and keeps the login as `name`. */
export function signIn(given: App, name = usualName): { address: string; finish: (landed: string) => Promise<void> } {
  const app = App.safeParse(given)
  if (!app.success) throw new NimbaError('INVALID_OPTIONS', app.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('\n'))
  const { client_id, auth_uri, callback_url } = app.data
  const state = randomUUID()
  const address = new URL(auth_uri)
  for (const [name, value] of Object.entries({ response_type: 'code', client_id, redirect_uri: callback_url, state })) address.searchParams.set(name, value)
  return {
    address: address.href,
    async finish(landed) {
      const answer = URL.canParse(landed) ? new URL(landed).searchParams : new URLSearchParams()
      const code = answer.get('code')
      if (!code || answer.get('state') !== state) {
        throw new NimbaError('SIGN_IN_FAILED', `That is not the address of a completed sign-in. ${answer.get('error_description') ?? answer.get('error') ?? 'Copy the whole address from the browser.'}`)
      }
      const { access_token: _, expires_in: _expires, ...login } = await token(app.data, { grant_type: 'authorization_code', code, redirect_uri: callback_url })
      if (!login.refresh_token) throw new NimbaError('SIGN_IN_FAILED', 'Marketing Cloud gave no refresh token. Give the installed package offline access, and connect again.')
      const complete = Login.safeParse({ ...app.data, ...login })
      if (!complete.success) throw new NimbaError('SIGN_IN_FAILED', 'Marketing Cloud did not name the addresses of its REST and SOAP services.')
      await keep(name, complete.data)
    },
  }
}

const keep = (name: string, login: Login) => writeLogin(service, name, loginText(login))

/** What may be shown of a login. */
export async function marketingCloudApp(name?: string): Promise<{ name: string; app: Omit<App, 'client_secret'> } | undefined> {
  const stored = await readLogin(service, name)
  if (!stored) return undefined
  const { client_id, auth_uri, token_uri, callback_url } = Login.parse(JSON.parse(stored.login))
  return { name: stored.name, app: { client_id, auth_uri, token_uri, callback_url } }
}

async function token({ client_id, client_secret, token_uri }: App, grant: Record<string, string>): Promise<Answer> {
  const response = await steadyFetch(token_uri, { method: 'POST', body: new URLSearchParams({ client_id, client_secret, ...grant }) })
  const answer = Answer.safeParse(await response.json().catch(() => undefined))
  // The answer can hold a token, so the error does not show it.
  if (!response.ok || !answer.success) throw new NimbaError('MARKETING_CLOUD_REFUSED', `Marketing Cloud did not accept the login (HTTP ${response.status}). Connect again with: nimba service connect marketing_cloud`)
  return answer.data
}

/** A Marketing Cloud account, with the login that `nimba service connect marketing_cloud` stored. */
export class MarketingCloud {
  private access?: { token: string; until: number }
  private constructor(private readonly name: string, private login: Login) {}

  static async connect(): Promise<MarketingCloud> {
    const stored = await readLogin(service)
    if (!stored) throw new NimbaError('MARKETING_CLOUD_NOT_CONNECTED', 'Connect Marketing Cloud first with: nimba service connect marketing_cloud')
    hide(stored.login)
    const account = new MarketingCloud(stored.name, Login.parse(JSON.parse(stored.login)))
    // The addresses can change with each token.
    await account.accessToken()
    return account
  }

  /** A token that works for at least another minute. */
  async accessToken(): Promise<string> {
    if (this.access && Date.now() < this.access.until) return this.access.token
    const { access_token, expires_in, ...renewed } = await token(this.login, { grant_type: 'refresh_token', refresh_token: this.login.refresh_token })
    // Marketing Cloud replaces the refresh token too, and the old one stops working.
    const login = { ...this.login, ...renewed }
    if (JSON.stringify(login) !== JSON.stringify(this.login)) await keep(this.name, login)
    hide(access_token)
    this.login = login
    this.access = { token: access_token, until: Date.now() + (expires_in - 60) * 1000 }
    return access_token
  }

  /** The address of the SOAP service. */
  get soapUrl() { return new URL('Service.asmx', this.login.soap_instance_url).href }
  /** The name of the account in its addresses, which some services want as the SFMC-TSSD header. */
  get subdomain() { return new URL(this.login.rest_instance_url).hostname.split('.')[0]! }

  /** What Marketing Cloud knows about the user who signed in. */
  async userInfo() {
    const url = new URL('v2/userinfo', this.login.rest_instance_url.replace('.rest', '.auth'))
    const response = await this.request(url.href)
    if (!response.ok) throw new NimbaError('MARKETING_CLOUD_FAILED', `Marketing Cloud did not describe the user (HTTP ${response.status}).`)
    return UserInfo.parse(await response.json())
  }

  /** A request with the token. A change that got no answer is an error that says so, because it may have happened. */
  async request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
    if (!secureUrl.safeParse(url).success) throw new NimbaError('INVALID_OPTIONS', `Nimba sends the Marketing Cloud token only to an https address, not to ${url}.`)
    const headers = { ...init.headers, authorization: `Bearer ${await this.accessToken()}` }
    try {
      return await steadyFetch(url, { ...init, headers })
    } catch (error) {
      if (!init.method || !isLostConnection(error) || wasNeverSent(error)) throw error
      throw new NimbaError('MARKETING_CLOUD_UNKNOWN', 'The connection to Marketing Cloud failed after the request was sent. Check there whether the change happened before you run this again.', { cause: error })
    }
  }
}
