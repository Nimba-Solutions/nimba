import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'

export type Sent = { method: string; path: string; body: any }
/** What GitHub answers, by method and path without the paging. A number is a status, a function sees the body, and a buffer is a download. */
export type Answers = Record<string, unknown>

/** A GitHub server on this machine with one repository, o/app, and a clone of it. It fails a request that no answer covers with 404. */
export async function gitHubProject(answers: Answers, { branch = 'main' } = {}) {
  vi.stubEnv('GITHUB_TOKEN', 'secret')
  const writes: Sent[] = []
  const tokens = new Set<string | undefined>()
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    tokens.add(request.headers.authorization)
    const path = decodeURIComponent(request.url!).replace(/^\/api\/v3\/repos\/o\/app\/?/, '')
    const page = /[?&]per_page=100&page=(\d+)$/.exec(path)
    const name = page ? path.slice(0, page.index) : path
    const method = request.method!
    const body = text ? JSON.parse(text) : undefined
    if (method !== 'GET') writes.push({ method, path: name, body })
    const found = answers[`${method} ${name}`]
    let answer = typeof found === 'function' ? found(body) : found
    if (page && Array.isArray(answer) && answer.length > 100) {
      const start = (Number(page[1]) - 1) * 100
      if (answer.length > start + 100) response.setHeader('link', '<next>; rel="next"')
      answer = answer.slice(start, start + 100)
    }
    if (answer === undefined || typeof answer === 'number') {
      response.statusCode = answer ?? 404
      return void response.end(response.statusCode === 204 ? undefined : '{"message":"No."}')
    }
    response.end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  const projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: projectDir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', branch)
  git('commit', '-q', '--allow-empty', '-m', 'first')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/app`
  // Each start of git is slow on a busy machine, so the rest goes through its files.
  await appendFile(join(projectDir, '.git/config'), `[remote "origin"]\n\turl = ${url}.git\n`)
  const commit = (await readFile(join(projectDir, '.git/refs/heads', branch), 'utf8')).trim()
  return {
    answers, writes, tokens, projectDir, url, git, commit,
    write: (file: string, text: string) => writeFile(join(projectDir, file), text),
    async close() {
      vi.unstubAllEnvs()
      await new Promise(done => { server.closeAllConnections(); server.close(done) })
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

/** The answers for a published release with an annotated tag. */
export const released = (tag: string, name: string, { commit = 'c'.repeat(40), message = '', published = '2026-01-01T00:00:00Z' } = {}): Answers => ({
  [`GET releases/tags/${tag}`]: { id: 7, tag_name: tag, name, html_url: `https://example.com/${tag}`, body: null, draft: false, published_at: published },
  [`GET git/ref/tags/${tag}`]: { object: { sha: `tag of ${tag}`, type: 'tag' } },
  [`GET git/tags/tag of ${tag}`]: { object: { sha: commit, type: 'commit' }, message },
})
