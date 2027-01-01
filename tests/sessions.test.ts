import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '../src/daemon/client.js'
import { Org } from '../src/salesforce/org.js'
import { OrgSessions } from '../src/salesforce/sessions.js'
import { stopWhenCancelled, writePolicy } from '../src/salesforce/guards.js'
import { localOrg, records } from './server.js'

const user = 'test@example.invalid'
let home: string
const closing: (() => Promise<unknown>)[] = []
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nimba-sessions-'))
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home)
  vi.stubEnv('SF_USE_GENERIC_UNIX_KEYCHAIN', 'true')
  vi.stubEnv('SF_DISABLE_LOG_FILE', 'true')
  expect(homedir()).toBe(home)
})
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
  vi.unstubAllEnvs()
  await rm(home, { force: true, recursive: true, maxRetries: 5 })
})

async function login(username = user, sandbox = true) {
  const server = await localOrg(({ soql, path }) => {
    if (soql?.includes('FROM Organization')) return records({ Id: '00D000000000001', IsSandbox: sandbox,
      TrialExpirationDate: '2030-01-01', NamespacePrefix: 'demo', OrganizationType: 'Developer Edition' })
    if (path === '/services/data') return [{ version: '64.0' }]
    if (path.endsWith('/singleaccess')) return { frontdoor_uri: 'https://example.invalid/sensitive-login' }
    if (path.endsWith('/executeAnonymous')) return { compiled: true, success: true }
    return records()
  })
  closing.push(server.close)
  const { StateAggregator } = await import('@salesforce/core')
  const state = await StateAggregator.create()
  expect(state.orgs.getPath(username)).toMatch(home)
  await state.orgs.read(username, false, false)
  state.orgs.set(username, { username, instanceUrl: server.org.connection.instanceUrl, orgId: '00D000000000001',
    accessToken: 'test-access', namespacePrefix: 'demo', orgEdition: 'Developer Edition' })
  await state.orgs.write(username)
  await state.aliases.setAndSave('dev', username)
  return { state, classified: () => server.received.filter(r => r.soql?.includes('FROM Organization')).length,
    writes: () => server.received.filter(r => r.path.endsWith('/executeAnonymous')).length }
}

it('shares a classified authorization across calls with separate request guards and transports', async () => {
  const { classified, writes } = await login()
  const pool = new OrgSessions()
  const stop = new AbortController()
  const policy = writePolicy({ production: 'deny', sandbox: 'deny', scratch: 'deny' }, async () => false)
  const [denied, allowed] = await Promise.all([
    pool.run(() => Org.connect('dev', [policy])), pool.run(() => Org.connect(user, [stopWhenCancelled(stop.signal)])),
  ])
  expect(denied.connection).not.toBe(allowed.connection)
  expect(denied.connection.getAuthInfo()).toBe(allowed.connection.getAuthInfo())
  expect(allowed.identity.kind).toBe('scratch')
  expect(allowed.namespace).toBe('demo')
  await expect(denied.connection.tooling.executeAnonymous('x();')).rejects.toMatchObject({ code: 'WRITE_DENIED' })
  await allowed.connection.tooling.executeAnonymous('x();')
  stop.abort()
  await expect(allowed.query('SELECT Id FROM Account')).rejects.toMatchObject({ code: 'CANCELLED' })
  await (await pool.run(() => Org.connect('dev'))).query('SELECT Id FROM Account')
  expect(writes()).toBe(1)
  expect(classified()).toBe(1)
  await new OrgSessions().run(() => Org.connect('dev'))
  expect(classified()).toBe(2)
  await Org.connect(user)
  await Org.connect(user)
  expect(classified()).toBe(4)
}, 30_000)

it('reclassifies after replacement, follows changed aliases and refuses deleted authorization', async () => {
  const sessions = new OrgSessions()
  const connect = () => sessions.run(() => Org.connect('dev'))
  await login()
  expect((await connect()).identity.kind).toBe('scratch')
  const replacement = await login(user, false)
  expect((await connect()).identity.kind).toBe('production')
  expect(replacement.classified()).toBe(1)
  replacement.state.orgs.update(user, { accessToken: 'rotated-access' })
  await replacement.state.orgs.write(user)
  expect((await connect()).connection.accessToken).toBe('rotated-access')
  expect(replacement.classified()).toBe(2)
  const alias = await login('other@example.invalid')
  expect((await connect()).identity.username).toBe('other@example.invalid')
  await alias.state.orgs.remove('other@example.invalid')
  await expect(connect()).rejects.toMatchObject({ code: 'ORG_NOT_FOUND' })
}, 30_000)

function cli(args: string[], input = '') {
  const result = promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), ...args],
    { cwd: home, windowsHide: true, timeout: 30_000 })
  result.child.stdin!.end(input)
  return result
}

it('keeps global org logins and shell input private across CLI calls', async () => {
  const { classified, writes } = await login(user, false)
  closing.unshift(() => cli(['daemon', 'stop']).catch(() => undefined))
  await cli(['org', 'connect', 'demo', '--org', 'dev', '--global-org'])
  expect(JSON.parse((await cli(['org', 'info', 'demo', '--json'])).stdout))
    .toMatchObject({ username: user, kind: 'production', isGlobal: true, namespace: 'demo' })
  expect((await cli(['org', 'browser', 'demo', '--url-only', '--path', '/home'])).stdout.trim())
    .toBe('https://example.invalid/sensitive-login')
  expect(classified()).toBe(1)
  const code = "console.log('private-eval', process.ppid); await tooling.executeAnonymous('x();').catch(e => console.log(e.code))"
  const result = await cli(['org', 'shell', 'demo', '--eval', code])
  expect(result.stdout).toContain('WRITE_DECLINED')
  expect(result.stderr).toContain('only read')
  expect(writes()).toBe(0)
  const directory = join(home, '.nimba', 'daemons')
  const [key] = await readdir(directory)
  const server = JSON.parse(await readFile(join(directory, key!, 'server.json'), 'utf8'))
  expect(result.stdout).toContain('private-eval ' + server.pid)
  expect(await readFile(join(home, '.nimba/logs/last-run.json'), 'utf8')).not.toContain('private-eval')
  await writeFile(join(home, 'shell.mjs'), "for await (const chunk of process.stdin) console.log(org.identity.kind, chunk.toString())")
  expect((await cli(['org', 'shell', 'demo', '--script', 'shell.mjs'], 'private-stdin')).stdout).toContain('production private-stdin')
  expect((await cli(['org', 'shell', 'demo'], "org.identity.kind\n.exit\n")).stdout).toContain("'production'")
  const lines = ['org.identity.kind\r', '.exit\r']
  let terminal = ''
  await invoke(home, { kind: 'shell', username: user, name: 'demo', terminal: true }, {
    shellInput: async () => lines.length ? Buffer.from(lines.shift()!) : null,
    shellOutput(channel, bytes) { if (channel === 'stdout') terminal += bytes.toString() },
    signal: AbortSignal.timeout(30_000),
  })
  expect(terminal).toContain("'production'")
  await cli(['org', 'remove', 'demo', '--global-org'])
  expect(JSON.parse((await cli(['org', 'list', '--json'])).stdout)).toEqual([])
  for (const file of await readdir(join(directory, key!))) {
    const content = await readFile(join(directory, key!, file), 'utf8')
    expect(content).not.toMatch(/sensitive-login|private-eval|private-stdin|@example\.invalid|test-access/)
  }
}, 120_000)
