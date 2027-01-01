import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import { gitHubToken } from '../src/services/github.js'
import { defaultLogin, loginNames, removeLogin, renameLogin, setDefaultLogin, writeLogin } from '../src/services/logins.js'
import { projectService } from '../src/services/project-services.js'
import { hide, redact } from '../src/services/redact.js'

const { keychain } = vi.hoisted(() => ({ keychain: new Map<string, string>() }))
vi.mock('../src/services/keychain.js', () => ({
  readSecret: async (name: string) => keychain.get(name),
  writeSecret: async (name: string, secret: string) => void keychain.set(name, secret),
  deleteSecret: async (name: string) => void keychain.delete(name),
}))

let root: string
let directory: string
beforeEach(async () => {
  keychain.clear()
  root = await mkdtemp(join(tmpdir(), 'nimba-'))
  directory = join(root, 'project')
  await mkdir(directory)
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root)
  vi.stubEnv('GITHUB_TOKEN', '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('keeps the login that a user already has, beside new ones', async () => {
  keychain.set('github', 'first')
  expect([await loginNames('github'), await gitHubToken()]).toEqual([['default'], 'first'])
  await writeLogin('github', 'work', 'second')
  expect([await loginNames('github'), await gitHubToken(), await gitHubToken('work')]).toEqual([['default', 'work'], 'first', 'second'])
  await renameLogin('github', 'default', 'home')
  expect([await gitHubToken(), keychain.has('github')]).toEqual(['first', false])
})

it('prefers the choice of a project to the choice for every project, and follows a rename', async () => {
  for (const name of ['a', 'b', 'c']) await writeLogin('github', name, name)
  await setDefaultLogin('github', 'b')
  await setDefaultLogin('github', 'c', directory)
  expect([await defaultLogin('github', root), await defaultLogin('github', directory)]).toEqual(['b', 'c'])
  await renameLogin('github', 'c', 'd')
  expect(await defaultLogin('github', directory)).toBe('d')
  await removeLogin('github', 'd')
  await removeLogin('github', 'b')
  expect(await defaultLogin('github', directory)).toBe('a')
  await expect(setDefaultLogin('github', 'b')).rejects.toMatchObject({ code: 'LOGIN_UNKNOWN' })
})

const yaml = `
services:
  billing:
    attributes:
      url: { required: true }
      api_key: { required: true, sensitive: true }
      region: { default: eu }
tasks: { bill: { class_path: bill } }`

async function load() {
  await writeFile(join(directory, 'nimba.yml'), yaml)
  return Project.load(directory)
}

it("gives a project's own task the login of a service that the project defines", async () => {
  await writeFile(join(directory, 'package.json'), '{ "type": "module" }')
  await writeFile(join(directory, 'bill.ts'), `import { BaseTask } from '@db-lyon/flowkit'
    export default class Bill extends BaseTask {
      get taskName() { return 'bill' }
      async execute() { return { success: true, data: await this.ctx.service('billing') } }
    }`)
  const project = await load()
  expect((await project.runTask('bill')).error).toMatchObject({ code: 'SERVICE_NOT_CONNECTED' })
  await projectService(project.config.services, directory, 'billing').connect('default', { url: 'https://pay.example.com', api_key: 'line one\nline two' })
  expect(keychain.get('services/billing/default')).toMatch(/^[\x21-\x7e]+$/)
  expect((await project.runTask('bill')).data).toEqual({ url: 'https://pay.example.com', api_key: 'line one\nline two', region: 'eu' })
})

it('reads a login from the environment before the keychain, and never repeats one that is wrong', async () => {
  const project = await load()
  vi.stubEnv('NIMBA_SERVICE_billing', '{"url":"https://ci.example.com","api_key":"from-ci"}')
  vi.stubEnv('NIMBA_SERVICE_billing__test', '{"url":"https://test.example.com","api_key":"for-tests"}')
  expect(await project.service('billing')).toMatchObject({ api_key: 'from-ci' })
  expect(await project.service('billing', 'test')).toMatchObject({ api_key: 'for-tests' })
  vi.stubEnv('NIMBA_SERVICE_billing', 'top-secret')
  await expect(project.service('billing')).rejects.toMatchObject({ code: 'SERVICE_INVALID', message: expect.not.stringContaining('top-secret') })
})

it('refuses a login without a value that the service needs, and a service with a name that Nimba uses', async () => {
  const project = await load()
  await expect(projectService(project.config.services, directory, 'billing').connect('default', { url: 'x' })).rejects.toThrow('api_key')
  await writeFile(join(directory, 'nimba.yml'), 'services: { github: {} }')
  await expect(Project.load(directory)).rejects.toThrow('github')
})

it.each([
  'force://PlatformCLI::5Aep861abc@acme.my.salesforce.com',
  'session 00D000000000001!AQEAQFsecret.value used',
  'https://acme.my.salesforce.com/secur/frontdoor.jsp?otp=secret',
  'Authorization: Bearer secret-token-value',
  'token ghp_secret123456',
  '{"client_secret": "a secret"}',
  'https://user:secret@example.com/repo.git',
  '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----',
])('hides the secret in %s', text => {
  expect(redact(text)).toContain('[hidden]')
  expect(redact(text)).not.toMatch(/secret(?!")|5Aep/)
})

it('hides every secret that it has read, wherever it appears', async () => {
  hide(JSON.stringify({ auth: [{ login: 'nested-credential' }] }))
  expect(redact('failed with nested-credential')).toBe('failed with [hidden]')
  keychain.set('github', 'unremarkable-text')
  await gitHubToken()
  expect(redact('failed with unremarkable-text here')).toBe('failed with [hidden] here')
})
