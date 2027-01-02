import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localOrg, records, type Received } from './server.js'

let directory: string
const closing: (() => Promise<unknown>)[] = []
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const yaml = (text: string) => writeFile(join(directory, 'nimba.yml'), text)
const token = '00D000000000001!token'

/** Start `nimba mcp` as a client would. `answer` makes it a client that can ask its user. */
async function connect({ answer, env = {}, plan = false }: { answer?: () => ElicitResult; env?: Record<string, string>; plan?: boolean } = {}) {
  const client = new Client({ name: 'test', version: '1' }, { capabilities: answer ? { elicitation: {} } : {} })
  if (answer) client.setRequestHandler(ElicitRequestSchema, answer)
  const errors: Error[] = []
  client.onerror = error => errors.push(error)
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/cli/index.js'), 'mcp', ...plan ? ['--access', 'plan'] : []],
    cwd: directory, stderr: 'ignore', env: { ...getDefaultEnvironment(), ...env },
  }))
  closing.push(() => client.close())
  const call = async (name: string, args: Record<string, unknown> = {}, options = {}) => {
    const { content, isError = false } = await client.callTool({ name, arguments: args }, CallToolResultSchema, options) as { content: { text: string }[]; isError?: boolean }
    return { isError, text: content[0]!.text }
  }
  return { client, call, errors }
}

/** A production org that the server process reaches over HTTP. */
async function production(rows: object[] = []) {
  const server = await localOrg(({ path, soql }: Received) => {
    if (soql?.includes('FROM Organization')) return records({ Id: '00D000000000001', IsSandbox: false, TrialExpirationDate: null, NamespacePrefix: null })
    if (soql) return { ...records(...rows), totalSize: 5000 }
    if (path.endsWith('/executeAnonymous')) return { compiled: true, success: true }
    if (path === '/services/data') return [{ version: '64.0' }]
    return { preferred_username: 'admin@example.com', organization_id: '00D000000000001', user_id: '005000000000001' }
  })
  closing.push(server.close)
  const applied = () => server.received.filter(({ path }) => path.endsWith('/executeAnonymous')).length
  return { applied, env: { SF_ORG_INSTANCE_URL: server.org.connection.instanceUrl, HOME: directory, USERPROFILE: directory } }
}

it('plans after an npm environment change without replacing a busy daemon', async () => {
  const env = { HOME: directory, USERPROFILE: directory }
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), 'daemon', ...args], { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })).stdout)
  await yaml('flows: { slow: { steps: { 1: { task: util_sleep, options: { seconds: 90 } } } } }')
  const { id } = await cli('start', 'flow', 'slow')
  closing.push(() => cli('stop'))
  const planner = await connect({ plan: true, env: { ...env, npm_config_prefix: directory } })
  const inspect = () => planner.call('plan_flow', { flow: 'slow' })
  try {
    expect((await inspect()).isError).toBe(true)
    expect(await cli('status', id)).toMatchObject({ state: 'running' })
  } finally { await cli('cancel', id) }
  await expect.poll(async () => (await cli('status', id)).state, { timeout: 20_000 }).toBe('cancelled')
  expect(await inspect()).toMatchObject({ isError: false, text: expect.stringContaining('util_sleep') })
  expect(await cli('status', id)).toMatchObject({ state: 'cancelled' })
}, 90_000)

it('reconnects CLI and MCP clients to the same worktree and cancels a background run', async () => {
  const env = { HOME: directory, USERPROFILE: directory, NIMBA_ENV: 'test' }
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), 'daemon', ...args], { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })).stdout)
  await yaml('tasks: { short: { class_path: nimba.LogLine, options: { line: secret-output } } }\nflows: { slow: { steps: { 1: { task: util_sleep, options: { seconds: 90 } } } } }')
  expect(await cli('status')).toEqual({ running: false })
  const first = await cli('start', 'task', 'short')
  closing.push(() => cli('stop'))
  const original = await connect({ env })
  const history = await original.call('watch_run', { id: first.id })
  expect(history.text).not.toContain('secret-output')
  expect(JSON.parse(history.text).run.state).toBe('succeeded')
  const changed = await connect({ env: { ...env, NIMBA_ENV: 'other' } })
  expect(await changed.call('start_run', { kind: 'task', name: 'short' }))
    .toMatchObject({ isError: true, text: expect.stringContaining('nimba daemon stop') })
  await changed.client.close()
  const { id, cursor } = JSON.parse((await original.call('start_run', { kind: 'flow', name: 'slow' })).text)
  await original.client.close()
  const next = await connect({ env })
  expect(JSON.parse((await next.call('list_runs')).text)).toMatchObject([{ id, state: 'running' }, { id: first.id }])
  expect(JSON.parse((await next.call('run_status', { id })).text)).toMatchObject({ id, state: 'running' })
  expect(await cli('list')).toMatchObject([{ id }, { id: first.id }])
  expect((await cli('watch', id, '--after', String(cursor), '--wait', '0')).events[0].seq).toBe(cursor + 1)
  expect((await next.call('cancel_run', { id })).isError).toBe(false)
  expect(await cli('status', id)).toMatchObject({ id, state: 'cancelled' })

  await yaml('flows: { finish: { steps: { 1: { task: util_sleep, options: { seconds: 2 } }, 2: { task: util_sleep, options: { seconds: 1 } } } } }')
  const observer = await connect({ env })
  const started = JSON.parse((await next.call('start_run', { kind: 'flow', name: 'finish' })).text)
  await next.client.close()
  let after = started.cursor
  const events = []
  for (;;) {
    const page = JSON.parse((await observer.call('watch_run', { id: started.id, after })).text)
    events.push(...page.events)
    after = page.cursor
    if (page.run.state !== 'running') {
      expect(page.run.state).toBe('succeeded')
      break
    }
  }
  expect(events.filter(event => event.type === 'step_finished').map(event => event.detail.step)).toEqual([1, 2])
}, 90_000)

it('shares saved metadata between CLI and MCP without a Salesforce login or nimba.yml', async () => {
  const env = { HOME: directory, USERPROFILE: directory }
  await writeFile(join(directory, 'sfdx-project.json'), '{"packageDirectories":[{"path":"src"}]}')
  await mkdir(join(directory, 'src/classes'), { recursive: true })
  await writeFile(join(directory, 'src/classes/QuoteBuilder.cls'), 'class QuoteBuilder {}')
  const { call } = await connect({ env })
  const result = await call('search_metadata', { query: 'quote builder' })
  expect(result.isError).toBe(false)
  expect(JSON.parse(result.text).items[0]).toMatchObject({ name: 'QuoteBuilder', package: 'src' })
  await writeFile(join(directory, 'src/classes/QuoteService.cls'), 'class QuoteService { QuoteBuilder b = new QuoteBuilder(); }')
  const cli = await promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), 'metadata', 'impact', 'QuoteBuilder', '--json'],
    { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })
  const grounded = await call('search_metadata', { query: 'QuoteBuilder' })
  expect(JSON.parse(grounded.text).items[0].references.usedBy).toEqual({ total: 1, examples: [
    { name: 'QuoteService', type: 'ApexClass', package: 'src', ambiguous: false, path: 'src/classes/QuoteService.cls' },
  ] })
  const plain = await call('search_metadata', { query: 'QuoteBuilder', context: false })
  expect(JSON.parse(plain.text).items[0]).not.toHaveProperty('references')
  const impact = await call('metadata_impact', { name: 'QuoteBuilder' })
  expect(JSON.parse(impact.text)).toEqual(JSON.parse(cli.stdout))
  expect(JSON.parse(impact.text).items[0].name).toBe('QuoteService')
  const graph = await call('metadata_dependencies', { components: ['QuoteBuilder'] })
  expect(JSON.parse(graph.text)).toMatchObject({ scope: 'dependencies', truncated: false,
    edges: expect.arrayContaining([expect.objectContaining({ path: 'src/classes/QuoteService.cls', line: 1, resolution: 'resolved' })]) })
  const candidates = await call('metadata_tests', { tests: ['QuoteBuilder'] })
  expect(JSON.parse(candidates.text)).toMatchObject({ scope: 'impacted-tests', items: [] })
  expect(JSON.parse((await call('metadata_check_flows')).text)).toMatchObject({ scope: 'flow-checks', total: 0 })
  const hotspots = await call('metadata_hotspots')
  expect(JSON.parse(hotspots.text)).toMatchObject({ scope: 'coupling-hotspots' })
  const cycles = await call('metadata_cycles')
  expect(JSON.parse(cycles.text)).toMatchObject({ scope: 'package-cycles', cycles: [] })
  expect((await call('metadata_history', { name: 'QuoteBuilder' })).isError).toBe(true)
  const planner = await connect({ env, plan: true })
  expect((await planner.client.listTools()).tools.map(t => t.name)).not.toContain('search_metadata')
}, 60000)

it('observes an ordinary CLI flow through MCP and deduplicates a durable turn after restart', async () => {
  const env = { HOME: directory, USERPROFILE: directory }
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), ...args], { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })).stdout)
  await yaml('flows: { demo: { steps: { 1: { task: util_sleep, options: { seconds: 2 } } } } }')
  const { call } = await connect({ env })
  const actions = await cli('action', 'list')
  expect(actions).toContainEqual({ name: 'query', effect: 'read', transport: 'native' })
  expect(JSON.parse((await call('list_actions')).text)).toEqual(actions)
  const done = promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), 'flow', 'run', 'demo', '--json'],
    { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })
  let id = ''
  await vi.waitFor(async () => {
    const [latest] = JSON.parse((await call('list_runs')).text)
    expect(latest.state).toBe('running')
    id = latest.id
  }, { timeout: 15000 })
  expect((await done).stdout).toContain('demo')
  const watched = JSON.parse((await call('watch_run', { id })).text)
  expect(watched.run.state).toBe('succeeded')
  expect(watched.events.map((e: { type: string }) => e.type)).toContain('step_finished')
  const review = JSON.parse((await call('review_run', { id })).text)
  expect(review).toMatchObject({ id, state: 'succeeded', incomplete: false, actions: [], jobs: [] })
  expect(review.steps).toContainEqual(expect.objectContaining({ state: 'done' }))
  expect(await cli('daemon', 'review', id)).toEqual(review)
  if (process.versions.node.startsWith('22.18.')) return
  const sessionId = crypto.randomUUID()
  const turnId = crypto.randomUUID()
  const input = { kind: 'flow', name: 'demo', sessionId, turnId }
  const first = JSON.parse((await call('start_run', input)).text)
  await vi.waitFor(async () => {
    expect(JSON.parse((await call('run_status', { id: first.id })).text).state).toBe('succeeded')
  }, { timeout: 15000 })
  await cli('daemon', 'stop')
  expect(JSON.parse((await call('start_run', input)).text).id).toBe(first.id)
  expect(JSON.parse((await call('list_turns', { sessionId })).text)).toEqual([{ sessionId, turnId, runId: first.id, state: 'succeeded' }])
  expect((await call('start_run', { ...input, name: 'other' })).isError).toBe(true)
  await cli('daemon', 'stop')
}, 60_000)

it('honors CLI policy edits across connected clients without restarting the daemon', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-home-'))
  const env = { HOME: home, USERPROFILE: home }
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), ...args], { cwd: directory, env: { ...getDefaultEnvironment(), ...env }, windowsHide: true })).stdout
  closing.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }), () => cli('daemon', 'stop'))
  await yaml('flows: { nested: { steps: { 1: { task: command, options: { command: echo test } } } } }')
  const { call } = await connect({ env })
  const inspect = async () => JSON.parse((await call('list_settings')).text).entries.scripts
  expect(await inspect()).toMatchObject({ value: 'allow', source: 'default' })
  await cli('settings', 'set', 'scripts', 'deny', '--user')
  await cli('settings', 'set', 'scripts', 'allow')
  expect(await inspect()).toMatchObject({ value: 'deny', source: 'user', ignored: ['project'] })
  const run = () => call('run_flow', { name: 'nested' })
  expect(await run()).toMatchObject({ isError: true, text: expect.stringMatching(/scripts denied|POLICY_DENIED/) })
  await cli('settings', 'reset', 'scripts', '--user')
  expect((await run()).isError).toBe(false)
}, 90_000)

it('lists and describes the project as nimba.yml stands at each call', async () => {
  await yaml('flows: { hello: { description: Say hello, steps: { 1: { task: command, options: { command: echo hi } } } } }')
  const { client, call } = await connect()
  expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual([
    'cancel_run', 'describe', 'feedback', 'list_actions', 'list_jobs', 'list_runs', 'list_settings', 'list_turns', 'list_writes', 'metadata_changes', 'metadata_check_flows', 'metadata_cycles', 'metadata_dependencies', 'metadata_history', 'metadata_hotspots', 'metadata_impact', 'metadata_tests', 'query_org', 'resume_job', 'retry_run', 'review_run', 'run_action', 'run_flow', 'run_status', 'run_task', 'search', 'search_metadata', 'start_run', 'stop_run', 'watch_run',
  ])
  expect(JSON.parse((await call('search', { text: 'HELLO' })).text)).toEqual({ flows: [{ name: 'hello', description: 'Say hello' }], tasks: [] })
  expect(JSON.parse((await call('describe', { name: 'query' })).text).task.options.query).toMatchObject({ required: true })
  await yaml('flows: { bye: { steps: { 1: { task: command, options: { command: echo bye } } } } }')
  expect(JSON.parse((await call('describe', { name: 'bye' })).text).flow.steps).toMatchObject([{ path: '1', name: 'command' }])
  expect(await call('describe', { name: 'hello' })).toMatchObject({ isError: true, text: expect.stringContaining('NOT_FOUND') })
}, 30_000)

it('keeps what a task prints out of the protocol, reports progress, and says when a result is cut', async () => {
  const flowkit = pathToFileURL(resolve('node_modules/@db-lyon/flowkit/dist/index.js')).href
  await writeFile(join(directory, 'noisy.js'), `import { BaseTask } from '${flowkit}'
  export default class Noisy extends BaseTask {
    get taskName() { return 'noisy' }
    async execute() {console.log('noise'); process.stdout.write('more noise\\n'); this.logger.info('Halfway'); return { success: true, data: { text: 'x'.repeat(50000) } } }
  }`)
  await writeFile(join(directory, 'package.json'), '{ "type": "module" }')
  await yaml('tasks: { noisy: { class_path: noisy } }\nflows: { loud: { steps: { 1: { task: noisy }, 2: { task: command, options: { command: exit 3 } } } } }')
  const { call, errors } = await connect()
  const progress: string[] = []
  const { isError, text } = await call('run_flow', { name: 'loud' }, { onprogress: ({ message }: { message?: string }) => progress.push(message ?? '') })
  expect(isError).toBe(true)
  expect(text).toContain('"steps":[{"path":"1","name":"noisy","state":"done"},{"path":"2","name":"command","state":"failed"}]')
  expect(text).toMatch(/\[Cut\. This is the first 20000 of \d+ characters\.\]$/)
  expect(text.length).toBeLessThan(20_100)
  expect(progress).toContain('Halfway')
  expect(errors).toEqual([])
}, 30_000)

it('refuses to change a production org when the client cannot ask, and says what the user can do', async () => {
  await yaml('tasks: {}')
  const org = await production()
  const { call } = await connect(org)
  const result = await call('run_task', { name: 'execute_anon', org: token, options: { apex: 'x();' } })
  expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/CONFIRMATION_REQUIRED.*writes: \{ production: allow \}/) })
  expect(org.applied()).toBe(0)
}, 30_000)

it('asks the user through the client, and changes the org only on a clear yes', async () => {
  await yaml('tasks: {}')
  const org = await production()
  const answers: ElicitResult[] = [{ action: 'decline' }, { action: 'accept', content: { allow: false } }, { action: 'accept', content: { allow: true } }]
  const { call } = await connect({ ...org, answer: () => answers.shift()! })
  const run = () => call('run_task', { name: 'execute_anon', org: token, options: { apex: 'x();' } })
  expect((await run()).isError).toBe(true)
  expect((await run()).isError).toBe(true)
  expect(org.applied()).toBe(0)
  expect(await run()).toMatchObject({ isError: false })
  expect(org.applied()).toBe(1)
}, 30_000)

it('returns whole records and the true total when a query matches too much', async () => {
  await yaml('tasks: {}')
  const { call } = await connect(await production(Array.from({ length: 300 }, (_, Id) => ({ attributes: { type: 'Account' }, Id, Name: 'n'.repeat(200) }))))
  const { text } = await call('query_org', { org: token, soql: 'SELECT Id, Name FROM Account' })
  const [json, note] = text.split('\n')
  const { total, records: shown } = JSON.parse(json!)
  expect(total).toBe(5000)
  expect(shown.at(-1)).toEqual({ Id: shown.length - 1, Name: 'n'.repeat(200) })
  expect(note).toContain(`${shown.length} of 5000 records`)
}, 30_000)

it('stops the running command and the rest of the flow when the client cancels', async () => {
  const slow = `node -e "const fs = require('fs'); fs.writeFileSync('started', ''); setTimeout(() => fs.writeFileSync('finished', ''), 4000)"`
  await yaml(`flows: { slow: { steps: { 1: { task: command, ignore_failure: true, options: { command: ${JSON.stringify(slow)} } }, 2: { task: command, options: { command: echo > next } } } } }`)
  const { call } = await connect()
  const stop = new AbortController()
  const running = call('run_flow', { name: 'slow' }, { signal: stop.signal })
  const exists = (name: string) => access(join(directory, name)).then(() => true, () => false)
  await vi.waitFor(async () => expect(await exists('started')).toBe(true), 15_000)
  stop.abort()
  await expect(running).rejects.toThrow()
  await new Promise(done => setTimeout(done, 4500))
  expect([await exists('finished'), await exists('next')]).toEqual([false, false])
}, 30_000)
