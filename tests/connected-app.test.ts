import type { Logger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CreateConnectedApp } from '../src/tasks/connected-app.js'
import { metadataOrg } from './metadata.js'
import { deployedFiles, isDeploy } from './soap.js'

const keychain = vi.hoisted(() => new Map<string, string>())
vi.mock('../src/services/keychain.js', async original => ({
  ...await original<object>(),
  readSecret: async (name: string) => keychain.get(name),
  writeSecret: async (name: string, secret: string) => { keychain.set(name, secret) },
}))

let server: Awaited<ReturnType<typeof metadataOrg>>
let logged: unknown[]
beforeEach(async () => {
  keychain.clear()
  logged = []
  server = await metadataOrg({})
})
afterEach(() => server.close())

async function create(options = {}) {
  const log = (...message: unknown[]) => { logged.push(message) }
  const logger = { debug: log, info: log, warn: log, error: log, child: () => logger } as unknown as Logger
  const result = await new CreateConnectedApp({ projectDir: '.', org: server.org, logger } as never, { label: 'ci', email: 'ops@example.com', ...options }).run()
  const deployed = await Promise.all(server.received.filter(request => isDeploy(request) && request.body.includes('ZipFile')).map(deployedFiles))
  return { result, app: deployed.at(-1)?.['connectedApps/ci.connectedApp'] ?? '' }
}
const valueOf = (xml: string, tag: string) => new RegExp(`<${tag}>(.*)</${tag}>`).exec(xml)?.[1]

it('deploys an app, and gives its secret only to the keychain', async () => {
  const { result, app } = await create({ connect: true })
  const [client_id, client_secret] = [valueOf(app, 'consumerKey')!, valueOf(app, 'consumerSecret')!]
  expect(result.data).toEqual({ client_id })
  expect(client_secret).toHaveLength(32)
  expect(JSON.parse(keychain.get('connected_app/ci')!)).toEqual({ client_id, client_secret })
  expect(JSON.stringify([result, logged])).not.toContain(client_secret)
})

it('refuses a username of another org than the one of the run', async () => {
  const { result, app } = await create({ username: 'someone@else.example' })
  expect(result.error).toMatchObject({ code: 'INVALID_OPTIONS', message: expect.stringContaining('--org') })
  expect(app).toBe('')
  expect((await create({ username: server.org.identity.username })).result.success).toBe(true)
})

it('replaces a secret in the keychain only when overwrite is set', async () => {
  keychain.set('connected_app/ci', 'old')
  const { result, app } = await create({ connect: true })
  expect(result.error).toMatchObject({ code: 'SECRET_EXISTS' })
  expect([app, keychain.get('connected_app/ci')]).toEqual(['', 'old'])
  expect((await create({ connect: true, overwrite: true })).result.success).toBe(true)
  expect(keychain.get('connected_app/ci')).not.toBe('old')
})
