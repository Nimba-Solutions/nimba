import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { connect } from '../src/daemon/client.js'
import { remote } from '../src/daemon/remote.js'
import { assertRevision } from '../src/daemon/revision.js'
import { access } from '../src/daemon/access.js'
import { OrgRecords } from '../src/orgs/records.js'
import { localOrg, records } from './server.js'

let home: string, root: string, revision: string
const cleanups: (() => Promise<unknown>)[] = []
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim()
const folder = (name: string) => join(home, '.nimba', 'remote', name)
const save = (name: string, content: object) => writeFile(join(folder(name), 'profile.json'),
  JSON.stringify({ project: 'demo', revision, ...content }), { mode: 0o600 })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nimba-remote-'))
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home)
  vi.stubEnv('SF_USE_GENERIC_UNIX_KEYCHAIN', 'true')
  vi.stubEnv('SF_DISABLE_LOG_FILE', 'true')
  expect(homedir()).toBe(home)
  root = join(home, 'checkout')
  await mkdir(root)
  git('init', '-q')
  await writeFile(join(root, 'nimba.yml'), [
    'tasks: { hello: { class_path: nimba.LogLine, options: { line: private-value } } }',
    'flows: { greet: { steps: { 1: { task: hello } } } }',
  ].join('\n'))
  await writeFile(join(root, '.gitignore'), 'nimba.local.yml\n')
  git('add', '.')
  git('commit', '-qm', 'test project')
  revision = git('rev-parse', 'HEAD')
})
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

it('binds a delegated approval to a clean checkout and the specific scratch org behind its name', async () => {
  const orgs = new OrgRecords(root)
  const input = { kind: 'flow', name: 'greet', org: 'dev' }
  const preview = () => access(root, 'start', input)
  await expect(preview()).rejects.toThrow(/scratch org/)
  const record = { state: 'created' as const, username: 'user@example.invalid', hub: 'hub', requestId: 'request',
    orgId: '00D000000000001', expires: new Date(Date.now() + 3600000).toISOString() }
  await orgs.set('dev', record)
  const first = await preview()
  expect(first).toMatchObject({ effect: 'execute', operation: 'flow/greet/dev' })
  await orgs.set('dev', { ...record, orgId: '00D000000000002' })
  expect((await preview()).binding).not.toBe(first.binding)
  await writeFile(join(root, 'nimba.local.yml'), 'tasks: {}')
  await expect(preview()).rejects.toThrow(/clean checkout/)
}, 30000)

it('rejects checkout drift, ignored overrides and hidden index changes', async () => {
  await assertRevision(root, revision)
  await expect(assertRevision(root, '0'.repeat(40))).rejects.toMatchObject({ code: 'REMOTE_REVISION' })
  await writeFile(join(root, 'nimba.local.yml'), '{}')
  await expect(assertRevision(root, revision)).rejects.toMatchObject({ code: 'REMOTE_REVISION' })
  await rm(join(root, 'nimba.local.yml'))
  git('update-index', '--assume-unchanged', 'nimba.yml')
  await writeFile(join(root, 'nimba.yml'), '{}')
  await expect(assertRevision(root, revision)).rejects.toMatchObject({ code: 'REMOTE_REVISION' })
})

async function gateway() {
  const gitOpenSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
  const openssl = existsSync(gitOpenSSL) ? gitOpenSSL : 'openssl'
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: home, windowsHide: true, stdio: 'ignore' })
  const cert = await readFile(join(home, 'cert.pem'))
  const key = await readFile(join(home, 'key.pem'))
  for (const profile of ['host', 'client']) {
    await mkdir(folder(profile), { recursive: true, mode: 0o700 })
    for (const file of ['cert.pem', 'key.pem', 'ca.pem']) {
      await writeFile(join(folder(profile), file), file === 'key.pem' ? key : cert, { mode: 0o600 })
    }
  }
  const peers = [{ id: 'ci', fingerprint256: new X509Certificate(cert).fingerprint256, scopes: ['start', 'observe', 'cancel'] }]
  const allow = [{ kind: 'flow', name: 'greet', target: 'validation', org: 'scratch' },
    { kind: 'task', name: 'unknown', target: 'validation', org: 'scratch' }]
  await save('host', { root, port: 0, peers, allow })
  const gateway = spawn(process.execPath, [resolve('dist/cli/index.js'), 'remote', 'serve', 'host'], { cwd: home, windowsHide: true })
  const closed = once(gateway, 'close')
  cleanups.push(async () => { gateway.kill(); await closed }, () => connect(false, root).then(client => client.shutdown(), () => undefined))
  const [chunk] = await Promise.race([once(gateway.stdout, 'data'), closed.then(() => { throw new Error('Gateway exited early.') })])
  const { port } = JSON.parse(chunk.toString())
  await save('client', { url: 'https://127.0.0.1:' + port })
  return remote('client')
}

it('runs only authorized turns over mutual TLS and waits for CI success or failure', async () => {
  const server = await localOrg(({ soql, path }) => {
    if (path === '/services/data') return [{ version: '64.0' }]
    if (soql?.includes('FROM Organization')) return records({ Id: '00D000000000001', IsSandbox: true, TrialExpirationDate: '2030-01-01', NamespacePrefix: null })
    return records()
  })
  cleanups.push(server.close)
  const { StateAggregator } = await import('@salesforce/core')
  const state = await StateAggregator.create()
  const user = 'test@example.invalid'
  await state.orgs.read(user, false, false)
  state.orgs.set(user, { username: user, accessToken: 'test-access', instanceUrl: server.org.connection.instanceUrl, orgId: '00D000000000001' })
  await state.orgs.write(user)
  await state.aliases.setAndSave('scratch', user)
  const client = await gateway()
  await expect(remote('../client')).rejects.toMatchObject({ code: 'REMOTE_PROFILE' })
  const repository = join(folder('client'), '.git')
  await mkdir(repository)
  await expect(remote('client')).rejects.toMatchObject({ code: 'REMOTE_PROFILE' })
  await rm(repository, { recursive: true })
  const input = { kind: 'flow', name: 'greet', turnId: randomUUID(), target: 'validation' }
  await expect(client.start({ ...input, target: 'another' })).rejects.toMatchObject({ status: 403 })
  await expect(client.start({ ...input, kind: 'task', name: 'hello' })).rejects.toMatchObject({ status: 403 })
  const extra = { ...input, options: { fix: true } }
  await expect(client.start(extra)).rejects.toMatchObject({ code: 'REMOTE_RUN' })
  const run = (kind: string, name: string, turn: string) => promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), 'remote', 'run', 'client', kind, name, '--target', 'validation', '--turn', turn],
    { cwd: home, windowsHide: true, timeout: 35_000 })
  const result = JSON.parse((await run(input.kind, input.name, input.turnId)).stdout)
  expect(result.state).toBe('succeeded')
  expect(await client.start(input)).toMatchObject({ id: result.id })
  expect(await client.list()).toHaveLength(1)
  expect(JSON.stringify(await client.events(result.id))).not.toMatch(/private-value|test-access|scratch|greet|detail/)
  await expect(run('task', 'unknown', randomUUID())).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('failed') })
  await writeFile(join(root, 'nimba.local.yml'), '{}')
  await expect(client.start({ ...input, turnId: randomUUID() })).rejects.toThrow()
}, 100_000)
