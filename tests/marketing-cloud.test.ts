import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { signIn } from '../src/services/marketing-cloud.js'
import { CreateMarketingCloudUser, CreateSubscriberAttribute, DeployMarketingCloudPackage, MarketingCloudUserInfo } from '../src/tasks/marketing-cloud.js'

const { secrets } = vi.hoisted(() => ({ secrets: new Map<string, string>() }))
vi.mock('../src/services/keychain.js', () => ({
  readSecret: async (name: string) => secrets.get(name),
  writeSecret: async (name: string, secret: string) => void secrets.set(name, secret),
  deleteSecret: async (name: string) => void secrets.delete(name),
}))
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }))

type Request = { path: string; body: string; headers: Record<string, unknown> }
let server: Server
let origin: string
let projectDir: string
let received: Request[]
/** What the server answers, by path. Several answers are given in turn, and the last one again. */
let answers: Record<string, unknown[]>
let refresh: number
beforeEach(async () => {
  secrets.clear()
  received = []
  refresh = 0
  answers = { '/v2/userinfo': [{ user: { name: 'Ada' }, organization: { stack_key: 'S1' }, rest: {}, application: {}, permissions: [] }] }
  server = createServer(async (request, response) => {
    if (request.socket.destroyed) return
    let body = ''
    for await (const chunk of request) body += chunk
    const path = request.url!
    received.push({ path, body, headers: request.headers })
    if (path === '/v2/token') {
      const used = new URLSearchParams(body).get('refresh_token')
      // A refresh token works once.
      if (used && used !== `refresh ${refresh}`) response.statusCode = 401
      return void response.end(JSON.stringify({ access_token: `access ${++refresh}`, expires_in: 1200, refresh_token: `refresh ${refresh}`, rest_instance_url: `${origin}/`, soap_instance_url: `${origin}/` }))
    }
    const queue = answers[path] ?? []
    const answer = queue.length > 1 ? queue.shift() : queue[0]
    if (answer === undefined) response.statusCode = 404
    response.end(typeof answer === 'string' ? answer : JSON.stringify(answer ?? {}))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
})
afterEach(async () => {
  await new Promise(done => { server.closeAllConnections(); server.close(done) })
  await rm(projectDir, { recursive: true, force: true })
})

const app = () => ({ client_id: 'id', client_secret: 'hush', auth_uri: `${origin}/v2/authorize`, token_uri: `${origin}/v2/token`, callback_url: 'https://localhost:8080/callback' })
async function connect() {
  const { address, finish } = signIn(app())
  await finish(`https://localhost:8080/callback?code=c1&state=${new URL(address).searchParams.get('state')}`)
}
const context = () => ({ projectDir, logger: noopLogger }) as never
const soap = (code: string, message = '') => `<soap:Envelope xmlns:soap="x"><soap:Body><CreateResponse xmlns="y"><Results><StatusCode>${code}</StatusCode><StatusMessage>${message}</StatusMessage><Object><Password>p&lt;1</Password></Object></Results></CreateResponse></soap:Body></soap:Envelope>`

it('signs in with a code, and accepts only the answer to its own sign-in', async () => {
  const { address, finish } = signIn(app())
  expect(Object.fromEntries(new URL(address).searchParams)).toMatchObject({ response_type: 'code', client_id: 'id', redirect_uri: 'https://localhost:8080/callback' })
  expect(address).not.toContain('hush')
  await expect(finish('https://localhost:8080/callback?code=c1&state=other')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' })
  expect([...secrets]).toEqual([])
  await connect()
  expect(Object.fromEntries(new URLSearchParams(received[0]!.body))).toEqual({ client_id: 'id', client_secret: 'hush', grant_type: 'authorization_code', code: 'c1', redirect_uri: 'https://localhost:8080/callback' })
})

it('refuses to send the client secret without https', () => {
  expect(() => signIn({ ...app(), token_uri: 'http://example.com/token' })).toThrow('token_uri: needs https')
})

it('says how to connect when there is no login', async () => {
  expect((await new MarketingCloudUserInfo(context(), {}).run()).error).toMatchObject({ code: 'MARKETING_CLOUD_NOT_CONNECTED' })
})

it('keeps each new refresh token, and leaves the technical parts out of the user info', async () => {
  await connect()
  for (const _ of [1, 2]) {
    const { success, data } = await new MarketingCloudUserInfo(context(), {}).run()
    expect({ success, data }).toEqual({ success: true, data: { user: { name: 'Ada' }, organization: { stack_key: 'S1' } } })
  }
  expect(received.at(-1)!.headers.authorization).toBe('Bearer access 3')
})

it('creates a user from escaped values, and leaves the password out of an error', async () => {
  await connect()
  answers['/Service.asmx'] = [soap('OK'), soap('Error', 'Name is taken')]
  const options = { parent_bu_mid: 1, default_bu_mid: '2', user_email: 'a@example.com', user_password: 'p<1', user_username: 'ada', role_id: 5 }
  expect((await new CreateMarketingCloudUser(context(), options).run()).success).toBe(true)
  const { body } = received.at(-1)!
  expect(body).toContain('<fueloauth>access 2</fueloauth>')
  expect(body).toContain('<Client><ID>1</ID></Client><DefaultBusinessUnit>2</DefaultBusinessUnit><Email>a@example.com</Email>')
  expect(body).toContain('<Password>p&#60;1</Password><UserID>ada</UserID><IsAPIUser>true</IsAPIUser><IsLocked>false</IsLocked><UserPermissions><ID>5</ID></UserPermissions>')
  const { error } = await new CreateMarketingCloudUser(context(), options).run()
  expect(error).toMatchObject({ code: 'MARKETING_CLOUD_FAILED', message: expect.stringContaining('Name is taken') })
  expect(error!.message).not.toContain('p<1')
})

it('does not repeat a change that got no answer', async () => {
  await connect()
  server.prependListener('request', request => { if (request.url === '/Service.asmx') { received.push({ path: 'cut', body: '', headers: {} }); request.socket.destroy() } })
  expect((await new CreateSubscriberAttribute(context(), { attribute_name: 'A' }).run()).error).toMatchObject({ code: 'MARKETING_CLOUD_UNKNOWN' })
  expect(received.filter(({ path }) => path === 'cut')).toHaveLength(1)
})

async function deploy(options = {}) {
  await connect()
  const zip = new JSZip()
  for (const [name, content] of Object.entries({ 'info.json': { modelVersion: '2' }, 'references.json': {}, 'input.json': [{ key: 'company' }], 'entities/assets/1.json': { a: 1 } })) zip.file(name, JSON.stringify(content))
  await writeFile(join(projectDir, 'package.zip'), await zip.generateAsync({ type: 'nodebuffer' }))
  return new DeployMarketingCloudPackage(context(), { package_zip_file: 'package.zip', name: 'job', endpoint: `${origin}/api`, custom_inputs: 'company:Acme', ...options }).run()
}

it('validates a package, and deploys it with the action that the validation found', async () => {
  const create = { type: 'create', available: true }
  Object.assign(answers, {
    '/api/validate': [{ id: 'v' }], '/api/deployments': [{ id: 'd' }],
    '/api/validate/v': [{ status: 'NOT_FOUND' }, { status: 'IN_PROGRESS' }, { status: 'DONE', entities: { assets: { 1: { actions: { update: { available: false }, create } } } } }],
    '/api/deployments/d': [{ status: 'IN_PROGRESS' }, { status: 'DONE', entities: { assets: { 1: { status: 'SUCCESS', issues: [] } } } }],
  })
  expect((await deploy()).error).toBeUndefined()
  const [validate, deployment] = ['/api/validate', '/api/deployments'].map(path => received.find(request => request.path === path)!)
  expect(validate!.headers).toMatchObject({ 'x-mcpm-job-id': 'job', 'sfmc-tssd': '127', authorization: 'Bearer access 2' })
  const payload = {
    namespace: { category: '', prepend: '', append: '', timestamp: true }, config: { preserveCategories: true },
    name: 'job', modelVersion: '2', references: {}, input: [{ key: 'company', value: 'Acme' }], entities: { assets: { 1: { a: 1 } } },
  }
  expect(JSON.parse(validate!.body)).toEqual(payload)
  expect(JSON.parse(deployment!.body)).toEqual({ ...payload, entities: { assets: { 1: { a: 1, action: create } } } })
})

it('fails with the ID of the deployment and the entities that failed', async () => {
  Object.assign(answers, {
    '/api/validate': [{ id: 'v' }], '/api/validate/v': [{ status: 'DONE' }], '/api/deployments': [{ id: 'd' }],
    '/api/deployments/d': [{ status: 'DONE', entities: { assets: { 1: { status: 'FAILED', issues: ['bad'] } } } }],
  })
  expect((await deploy()).error).toMatchObject({ code: 'DEPLOY_FAILED', message: expect.stringMatching(/Deployment d .*\nassets\/1: FAILED\. \["bad"\]/) })
})

it('gives up on a validation that Marketing Cloud never finds, and refuses an input the package lacks', async () => {
  Object.assign(answers, { '/api/validate': [{ id: 'v' }], '/api/validate/v': [{ status: 'NOT_FOUND' }] })
  expect((await deploy()).error).toMatchObject({ code: 'MARKETING_CLOUD_FAILED', message: expect.stringContaining('does not know') })
  expect(received.filter(({ path }) => path === '/api/validate/v')).toHaveLength(11)
  expect((await deploy({ custom_inputs: 'other:1' })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
  expect(received.some(({ path }) => path === '/api/deployments')).toBe(false)
})
