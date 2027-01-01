import { NimbaError } from '../errors.js'
import { readLogin, usualName, writeLogin } from './logins.js'
import { hide } from './redact.js'

const service = 'github'

/** Check a token with GitHub, then keep it in the keychain. */
export async function connectGitHub(token: string, name = usualName): Promise<void> {
  const response = await fetch('https://api.github.com/user', { headers: { authorization: `Bearer ${token}`, 'user-agent': 'nimba' } })
  if (!response.ok) throw new NimbaError('GITHUB_REFUSED', `GitHub did not accept the token (HTTP ${response.status}).`)
  await writeLogin(service, name, token)
}

/** The GitHub token. Without a name, it comes from GITHUB_TOKEN, so CI needs no keychain, or else from the default login in the keychain. */
export async function gitHubToken(name?: string): Promise<string | undefined> {
  const token = name === undefined && process.env.GITHUB_TOKEN || (await readLogin(service, name))?.login
  hide(token)
  return token
}

/** Put a text in a secret gist of the user. Returns its address. */
export async function createGist(description: string, filename: string, content: string): Promise<string> {
  const token = await gitHubToken()
  if (!token) throw new NimbaError('SERVICE_NOT_CONNECTED', 'A gist needs a GitHub token. Connect one with: nimba service connect github')
  const response = await fetch('https://api.github.com/gists', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'user-agent': 'nimba' },
    body: JSON.stringify({ description, public: false, files: { [filename]: { content } } }),
  })
  if (!response.ok) {
    const advice = [403, 404].includes(response.status) ? ' The token may lack the right to create gists, which GitHub calls the gist scope.' : ''
    throw new NimbaError('GITHUB_FAILED', `GitHub did not create the gist (HTTP ${response.status}).${advice}`)
  }
  return (await response.json() as { html_url: string }).html_url
}

/** Run `work` with the stored token in GITHUB_TOKEN, the only place flowkit takes one from. */
export async function withGitHubToken<T>(work: () => Promise<T>): Promise<T> {
  const token = process.env.GITHUB_TOKEN ? undefined : await gitHubToken()
  if (!token) return work()
  process.env.GITHUB_TOKEN = token
  try {
    return await work()
  } finally {
    delete process.env.GITHUB_TOKEN
  }
}
