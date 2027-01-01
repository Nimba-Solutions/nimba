import { NimbaError } from '../errors.js'
import { steadyFetch } from '../network.js'
import { download, unpack } from '../packages/archive.js'

/** Gives the token for a host, or nothing for a host that must not see it. */
export type TokenFor = (host: string) => Promise<string | undefined>

/** One repository, through the GitHub API. */
export class Repository {
  /** Who owns it, as GitHub names a branch in a search: `owner:branch`. */
  readonly owner: string
  readonly name: string
  private readonly server: string
  private readonly api: string

  constructor(readonly url: string, private readonly tokenFor: TokenFor) {
    const { origin, host, pathname } = new URL(url)
    const [owner, name] = pathname.replace(/\.git$/, '').split('/').filter(Boolean)
    if (!owner || !name) throw new NimbaError('INVALID_REPOSITORY', `${url} is not the address of a GitHub repository.`)
    this.owner = owner
    this.name = name
    this.server = host === 'github.com' ? 'https://api.github.com' : `${origin}/api/v3`
    this.api = `${this.server}/repos/${owner}/${name}`
  }

  /** What is at `path`, or undefined when there is nothing. GitHub answers 422 for a commit it does not have. */
  async get<T>(path = ''): Promise<T | undefined> {
    const response = await this.request('GET', path)
    if ([404, 422].includes(response.status)) return undefined
    return await (await this.accepted(response, path)).json() as T
  }

  async need<T>(path = ''): Promise<T> {
    const found = await this.get<T>(path)
    if (found === undefined) throw new NimbaError('GITHUB_FAILED', `${this.url} has no ${path || 'repository'}, or the token cannot read it.`)
    return found
  }

  async defaultBranch(): Promise<string> {
    return (await this.need<{ default_branch: string }>()).default_branch
  }

  /** Every item of a list, from all its pages. */
  async list<T>(path: string): Promise<T[]> {
    const items: T[] = []
    for await (const page of this.pages<T>(path)) items.push(...page)
    return items
  }

  /** The pages of a list. A caller that finds what it needs can stop, because a large project has dozens. */
  async *pages<T>(path: string): AsyncGenerator<T[]> {
    for (let page = 1; ; page++) {
      const response = await this.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
      yield await (await this.accepted(response, path)).json() as T[]
      if (!response.headers.get('link')?.includes('rel="next"')) return
    }
  }

  async post<T>(path: string, body: object): Promise<T> {
    return await (await this.accepted(await this.request('POST', path, body), path)).json() as T
  }

  async patch(path: string, body: object): Promise<void> {
    await this.accepted(await this.request('PATCH', path, body), path)
  }

  /** Merge a commit into a branch. */
  async merge(branch: string, commit: string): Promise<'merged' | 'up to date' | 'conflict'> {
    const response = await this.request('POST', 'merges', { base: branch, head: commit })
    if (response.status === 409) return 'conflict'
    return (await this.accepted(response, `merge into ${branch}`)).status === 204 ? 'up to date' : 'merged'
  }

  /** Markdown as GitHub shows it in this repository, in HTML. */
  async render(markdown: string): Promise<string> {
    const body = JSON.stringify({ text: markdown, mode: 'gfm', context: `${this.owner}/${this.name}` })
    const response = await steadyFetch(`${this.server}/markdown`, { method: 'POST', headers: await this.headers(), body })
    return (await this.accepted(response, 'markdown')).text()
  }

  /** Write the repository's files at `ref` into `directory`. */
  async unpack(ref: string, directory: string) {
    const response = await download(`${this.api}/zipball/${encodeURIComponent(ref)}`, await this.headers())
    await unpack(await response.arrayBuffer(), directory, 1)
  }

  private async request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: object): Promise<Response> {
    const headers = await this.headers()
    if (method !== 'GET' && !headers.authorization) {
      throw new NimbaError('GITHUB_TOKEN_REQUIRED', `Changing ${this.url} needs a token. Set GITHUB_TOKEN, or run "nimba service connect github".`)
    }
    return steadyFetch([this.api, path].filter(Boolean).join('/'), { method, headers, ...body && { body: JSON.stringify(body) } })
  }

  private async accepted(response: Response, path: string): Promise<Response> {
    if (response.ok) return response
    const { message, errors = [] } = await response.json().catch(() => ({})) as { message?: string; errors?: { message?: string; code?: string }[] }
    const reasons = [message, ...errors.map(error => error.message ?? error.code)].filter(Boolean).join(' ')
    throw new NimbaError('GITHUB_FAILED', `GitHub answered ${response.status} for ${path} of ${this.url}. ${reasons}`.trim())
  }

  private async headers(): Promise<Record<string, string>> {
    const token = await this.tokenFor(new URL(this.url).host)
    return { accept: 'application/vnd.github+json', 'user-agent': 'nimba', ...token && { authorization: `Bearer ${token}` } }
  }
}
