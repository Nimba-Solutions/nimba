import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { GatherReleaseNotes, PullRequests, ReleaseReport } from '../src/tasks/github-reports.js'
import { gitHubProject, released, type Answers } from './github.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })

async function setUp(answers: Answers) {
  const project = await gitHubProject(answers)
  closing.push(project.close)
  const logged: string[] = []
  const log = (...parts: unknown[]) => { logged.push(String(parts.findLast(part => typeof part === 'string'))) }
  const logger = { info: log, warn: log, error: log, debug: vi.fn(), child: () => logger }
  return { ...project, logged, context: { projectDir: project.projectDir, logger } as never }
}

it('lists every open pull request', async () => {
  const { context, logged } = await setUp({ 'GET pulls?state=open': Array.from({ length: 101 }, (_, index) => ({ number: index + 1, title: 'Change' })) })
  expect((await new PullRequests(context, {}).run()).success).toBe(true)
  expect(logged.filter(line => /^#\d+: Change$/.test(line))).toHaveLength(101)
})

const release = (name: string, created_at: string, body: string | null, more = {}) => ({
  ...released(name, name)[`GET releases/tags/${name}`] as object, prerelease: false, created_at, body, ...more,
})
const row = (name: string, created: string, sandbox: string | null = null, production: string | null = null, beta = false) => ({
  url: `https://example.com/${name}`, name, tag: name, beta, time_created: created, time_push_sandbox: sandbox, time_push_production: production,
})

it('reports the push dates in the notes of the releases between two days', async () => {
  const { context, logged } = await setUp({ 'GET releases': [
    release('draft', '2026-03-01T00:00:00Z', null, { draft: true }),
    release('1.4', '2026-03-01T00:00:01Z', null),
    release('1.3', '2026-03-01T00:00:00Z', 'Sandbox orgs: 2026-03-02\r\nProduction orgs: soon'),
    release('1.3-beta', '2026-02-20T00:00:00Z', null, { prerelease: true }),
    release('1.2', '2026-02-01T00:00:00Z', 'Text\nSandbox orgs: 2026-02-02 at noon\nProduction orgs: 2026-02-09'),
    release('1.1', '2026-01-31T23:59:59Z', null),
  ] })
  const prefixes = { push_prefix_sandbox: 'Sandbox orgs: ', push_prefix_production: 'Production orgs: ' }
  const between = { ...prefixes, date_start: '2026-02-01', date_end: '2026-03-01' }
  const [march, february] = [row('1.3', '2026-03-01T00:00:00Z', '2026-03-02'), row('1.2', '2026-02-01T00:00:00Z', '2026-02-02', '2026-02-09')]
  expect((await new ReleaseReport(context, between).run()).data).toEqual({ releases: [march, february] })
  expect(logged).toEqual([expect.stringContaining('"Production orgs: soon"')])
  expect((await new ReleaseReport(context, { ...between, include_beta: true }).run()).data)
    .toEqual({ releases: [march, row('1.3-beta', '2026-02-20T00:00:00Z', null, null, true), february] })
})

it('gathers the notes of several repositories into one page', async () => {
  const asked: { path: string; body: string }[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    asked.push({ path: request.url!, body })
    const name = /\/repos\/o\/(\w+)\/releases\/latest$/.exec(request.url!)?.[1]
    if (request.url === '/api/v3/markdown') return void response.end(`<p>${JSON.parse(body).text}</p>`)
    response.writeHead(name === 'none' ? 404 : 200).end(JSON.stringify({ body: `Notes of ${name}` }))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  closing.push(() => new Promise(done => { server.closeAllConnections(); server.close(done) }))
  const { context, git, projectDir } = await setUp({})
  git('remote', 'set-url', 'origin', `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/app`)

  expect((await new GatherReleaseNotes(context, { repos: [{ owner: 'o', repo: 'one' }, { owner: 'o', repo: 'two' }] }).run()).success).toBe(true)
  const page = await readFile(join(projectDir, 'github_release_notes.html'), 'utf8')
  expect(page).toContain('<ul><li><a href="#one">one</a></li><li><a href="#two">two</a></li></ul>')
  expect(page).toContain('<h1 id="two">two</h1><hr><p>Notes of two</p><hr>')
  expect(JSON.parse(asked[1]!.body)).toEqual({ text: 'Notes of one', mode: 'gfm', context: 'o/one' })
  expect((await new GatherReleaseNotes(context, { repos: [{ owner: 'o', repo: 'none' }] }).run()).error).toMatchObject({ code: 'RELEASE_NOT_FOUND' })
})
