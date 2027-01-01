import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { runInTerminal, salesforceCliCommand } from '../tasks/external-tool.js'

/** A URL that logs a browser in to the org, once, and shows `path` there. Treat it as a password. */
export async function loginUrl({ connection }: Org, path?: string): Promise<string> {
  const page = path === undefined ? '' : `?${new URLSearchParams({ redirect_uri: path.replace(/^\/*/, '') })}`
  const { frontdoor_uri: url } = await connection.request<{ frontdoor_uri?: string }>(`/services/oauth2/singleaccess${page}`)
  if (!url) throw new Error('Salesforce returned no login URL.')
  return url
}

const Answer = z.object({ status: z.number().optional(), name: z.string().optional(), result: z.object({ username: z.string().min(1) }).optional().catch(undefined) })

/**
 * Let the Salesforce CLI log a person in to an org in the browser. Returns the username.
 * `address` is where they log in, such as https://test.salesforce.com. The aliases and defaults of the Salesforce CLI stay as they are.
 */
export async function logInInBrowser(address: string, signal?: AbortSignal): Promise<string> {
  const tool = { command: salesforceCliCommand(), install: 'npm install --global @salesforce/cli' }
  const output = await runInTerminal(tool, { args: ['org', 'login', 'web', '--json', '--instance-url', loginAddress(address)] }, signal)
  // The output can hold tokens, so no error may repeat it.
  const { status, name, result } = answerIn(output)
  if (status !== 0 || !result) {
    const why = name && /^\w+$/.test(name) ? ` It reported ${name}.` : ''
    throw new NimbaError('LOGIN_FAILED', `The Salesforce CLI did not log in.${why} Try "sf org login web" to see more.`)
  }
  return result.username
}

function answerIn(output: string): z.infer<typeof Answer> {
  try {
    return Answer.parse(JSON.parse(output))
  } catch {
    return {}
  }
}

/** The login goes to this address, so it must be an https one that serves a login page. */
function loginAddress(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined
  if (url?.protocol !== 'https:') throw new NimbaError('INVALID_OPTIONS', 'Give the login URL as an https address, such as https://acme.my.salesforce.com.')
  if (url.hostname.includes('.lightning.')) {
    throw new NimbaError('INVALID_OPTIONS', 'An address with .lightning. has no login page. Use the one that ends in .my.salesforce.com.')
  }
  return url.origin
}
