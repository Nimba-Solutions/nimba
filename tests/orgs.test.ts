import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noopLogger } from '@db-lyon/flowkit'
import { NimbaError } from '../src/errors.js'
import { scratchDefinitions } from '../src/orgs/definitions.js'
import type { DevHub, ScratchInfo, ScratchRequest } from '../src/orgs/dev-hub.js'
import { loginUrl } from '../src/orgs/login.js'
import { ProjectOrgs } from '../src/orgs/project-orgs.js'
import { OrgRecords } from '../src/orgs/records.js'
import { Org } from '../src/salesforce/org.js'
import { localOrg } from './server.js'

let root: string
let project: string
let hub: MemoryHub
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-orgs-'))
  project = join(root, 'project')
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root)
  await mkdir(join(project, 'orgs'), { recursive: true })
  await writeFile(join(project, 'orgs', 'dev.json'), '{ "edition": "Developer" }')
  hub = new MemoryHub()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

/** A Dev Hub in memory. It shows when Nimba asks for an org, not what Salesforce does. */
class MemoryHub implements DevHub {
  readonly username = 'hub'
  readonly requests: (ScratchRequest & ScratchInfo)[] = []
  readonly finished: string[] = []
  /** Runs after the Dev Hub has accepted a request. */
  onAccepted = () => {}
  onFinish = () => {}

  async request(request: ScratchRequest) {
    const number = this.requests.push({
      ...request, Status: 'Active', ScratchOrg: `org${this.requests.length}`, SignupUsername: `user${this.requests.length}`,
      ExpirationDate: '2999-01-01', ErrorCode: null,
    })
    this.onAccepted()
    return String(number - 1)
  }
  async find(tag: string) {
    const at = this.requests.findIndex(request => request.tag === tag)
    return at < 0 ? undefined : String(at)
  }
  async read(id: string) { return this.requests[Number(id)] }
  async finish(id: string) {
    this.onFinish()
    this.finished.push(id)
  }
  async delete(orgId: string) { this.requests.find(request => request.ScratchOrg === orgId)!.Status = 'Deleted' }
}

/** A new instance each time, as each `nimba` command has. */
const orgs = (scratch = {}, settings = {}) => new ProjectOrgs(project, scratchDefinitions(project, { scratch }), { openHub: async () => hub, pollEvery: 5, ...settings })
const failure = (code: string) => expect.objectContaining({ code })

it('offers the usual names that have a definition file, and the names in nimba.yml', async () => {
  const definitions = scratchDefinitions(project, { scratch: { qa: { config_file: 'orgs/dev.json' } } })
  expect([...definitions.keys()]).toEqual(['dev', 'qa'])
  expect([definitions.get('dev')?.days, definitions.get('qa')?.days]).toEqual([7, 1])
  await expect(orgs().username('beta')).resolves.toBe('beta')
})

it('reports scratch org creation and reuse separately', async () => {
  const logger = { ...noopLogger, info: vi.fn() }
  vi.spyOn(hub, 'read').mockImplementationOnce(async () => ({ ...hub.requests[0]!, Status: 'Creating' }))
  await orgs().username('dev', { logger })
  expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Creating scratch org dev.*dev.json.*Developer.*7 days/))
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Scratch org request 0'))
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Logging in and applying settings'))
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('2999-01-01'))
  logger.info.mockClear()
  await orgs().username('dev', { logger })
  expect(logger.info).toHaveBeenCalledTimes(1)
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Reusing scratch org dev'))
})

it('creates an org on first use, uses it again, and replaces it once it is gone', async () => {
  expect(await orgs().username('dev')).toBe('user0')
  expect(await orgs().username('dev')).toBe('user0')
  expect(hub.requests).toMatchObject([{ shape: { edition: 'Developer' }, days: 7 }])
  hub.requests[0]!.Status = 'Deleted'
  expect(await orgs().info('dev')).toMatchObject({ state: 'expired' })
  hub.onAccepted = () => { hub.requests[1]!.ExpirationDate = '2020-01-01' }
  expect(await orgs().username('dev')).toBe('user1')
  hub.onAccepted = () => {}
  expect(orgs().list()).toMatchObject([{ state: 'expired' }])
  expect(await orgs().username('dev')).toBe('user2')
})

it('creates one org when two commands need it at once, and keeps both records of two names', async () => {
  const scratch = { qa: { config_file: 'orgs/dev.json' } }
  const [first, second] = await Promise.all([orgs(scratch).username('dev'), orgs(scratch).username('dev'), orgs(scratch).username('qa')])
  expect(first).toBe(second)
  expect(hub.requests).toHaveLength(2)
  expect(orgs(scratch).list().map(({ name, state }) => [name, state])).toEqual([['dev', 'created'], ['qa', 'created']])
})

it('finds the org of a request whose answer was lost, in the same run', async () => {
  hub.onAccepted = () => { throw new Error('socket hang up') }
  expect(await orgs().username('dev')).toBe('user0')
  expect(hub.requests).toHaveLength(1)
})

it('continues a creation that stopped before the request ID was saved', async () => {
  await new OrgRecords(project).set('dev', { state: 'creating', hub: 'hub', tag: 'lost', since: new Date().toISOString() })
  await hub.request({ shape: {}, days: 7, tag: 'lost' })
  expect(await orgs().username('dev')).toBe('user0')
  expect(hub.requests).toHaveLength(1)
})

it('continues a creation that stopped while Salesforce worked or during setup', async () => {
  hub.onAccepted = () => { hub.requests[0]!.Status = 'Creating' }
  const stopped = orgs().username('dev', { signal: AbortSignal.timeout(100) })
  await expect(stopped).rejects.toThrow()
  expect(orgs().list()).toMatchObject([{ name: 'dev', state: 'creating' }])
  hub.requests[0]!.Status = 'Active'
  hub.onFinish = () => { throw new Error('bad settings') }
  await expect(orgs().username('dev')).rejects.toEqual(failure('SCRATCH_UNFINISHED'))
  hub.onFinish = () => {}
  expect(await orgs().username('dev')).toBe('user0')
  expect(hub.requests).toHaveLength(1)
})

it('looks again for a request that failed on the way, but forgets one the Dev Hub refused', async () => {
  const request = vi.spyOn(hub, 'request').mockRejectedValueOnce(new Error('socket hang up'))
  await expect(orgs().create('dev')).rejects.toThrow('socket hang up')
  expect(orgs().list()).toMatchObject([{ state: 'creating' }])
  await expect(orgs().create('dev')).rejects.toEqual(failure('SCRATCH_UNCONFIRMED'))
  await expect(orgs().delete('dev')).rejects.toEqual(failure('SCRATCH_UNCONFIRMED'))
  expect(request).toHaveBeenCalledTimes(1)
  await orgs().remove('dev')
  request.mockRejectedValueOnce(new NimbaError('SCRATCH_REFUSED', 'no orgs left'))
  await expect(orgs().create('dev')).rejects.toThrow('no orgs left')
  expect(orgs().list()).toMatchObject([{ state: 'not created' }])
})

it('forgets a request that Salesforce accepted and could not fulfil, and says why', async () => {
  hub.onAccepted = () => { Object.assign(hub.requests[0]!, { Status: 'Error', ErrorCode: 'S-1006' }) }
  await expect(orgs().create('dev')).rejects.toThrow('S-1006')
  expect(orgs().list()).toMatchObject([{ state: 'not created' }])
})

it('deletes an org it created, finished or not, and never one that was connected', async () => {
  await orgs().create('dev')
  await expect(orgs().create('dev')).rejects.toEqual(failure('ORG_EXISTS'))
  await orgs().delete('dev')
  await new OrgRecords(project).set('dev', { state: 'creating', hub: 'hub', tag: 'lost', since: new Date().toISOString() })
  await hub.request({ shape: {}, days: 7, tag: 'lost' })
  await orgs().delete('dev')
  expect(hub.requests.map(request => request.Status)).toEqual(['Deleted', 'Deleted'])
  await expect(orgs().delete('dev')).rejects.toEqual(failure('ORG_NOT_CREATED'))

  await new OrgRecords(project).set('customer', { state: 'connected', username: 'admin@example.com' })
  await expect(orgs().delete('customer')).rejects.toEqual(failure('ORG_NOT_OWNED'))
  expect(await orgs().username('customer')).toBe('admin@example.com')
})

it('keeps a default org, which must be a name the project knows', async () => {
  await expect(orgs().setDefault('nowhere')).rejects.toEqual(failure('ORG_UNKNOWN'))
  await orgs().setDefault('dev')
  expect(orgs().default).toBe('dev')
  await orgs().setDefault(undefined)
  expect(orgs().default).toBeUndefined()
  expect(await readdir(join(root, '.nimba', 'orgs'))).toHaveLength(1)
})

it('runs the setup flow once, right after it creates the org', async () => {
  const runs: unknown[] = []
  const setupFlow = (flow: string) => async (org: object) => { runs.push([flow, org]) }
  const scratch = { dev: { setup_flow: 'prepare' } }
  await orgs(scratch, { setupFlow }).username('dev')
  await orgs(scratch, { setupFlow }).username('dev')
  expect(runs).toEqual([['prepare', { name: 'dev', username: 'user0' }]])
})

it('keeps an org whose setup flow failed, and creates none for a setup flow that does not exist', async () => {
  const scratch = { dev: { setup_flow: 'prepare' } }
  const missing = () => { throw new NimbaError('FLOW_NOT_FOUND', 'no flow') }
  await expect(orgs(scratch, { setupFlow: missing }).create('dev')).rejects.toEqual(failure('FLOW_NOT_FOUND'))
  expect(hub.requests).toEqual([])
  const fails = () => async () => { throw new Error('bad step') }
  await expect(orgs(scratch, { setupFlow: fails }).create('dev')).rejects.toThrow('bad step')
  expect(await orgs(scratch, { setupFlow: fails }).username('dev')).toBe('user0')
})

it('asks for the release and leaves out ancestors as nimba.yml says', async () => {
  await orgs({ dev: { release: 'preview', noancestors: true } }).create('dev')
  expect(hub.requests).toMatchObject([{ shape: { edition: 'Developer', release: 'preview' }, noancestors: true }])
})

it('creates an org under a name of its own from a definition of the project, again and again', async () => {
  const hubs: (string | undefined)[] = []
  const openHub = async (username?: string) => { hubs.push(username); return hub }
  await expect(orgs().scratch('mine', { config: 'nowhere' })).rejects.toEqual(failure('SCRATCH_DEFINITION'))
  await expect(orgs().scratch('mine', { config: 'dev', days: 31 })).rejects.toEqual(failure('INVALID_OPTIONS'))
  await orgs().scratch('mine', { config: 'dev', days: 3, release: 'previous', hub: 'other-hub' })
  expect(orgs().list()).toMatchObject([{ name: 'dev' }, { name: 'mine', state: 'not created', config: 'dev', days: 3 }])
  await orgs({}, { openHub }).username('mine')
  expect(hub.requests).toMatchObject([{ shape: { edition: 'Developer', release: 'previous' }, days: 3 }])
  expect(hubs).toEqual(['other-hub'])
  await orgs().delete('mine')
  expect(await orgs().username('mine')).toBe('user1')
})

it('forgets expired orgs, and deletes the others only when asked', async () => {
  await orgs().scratch('old', { config: 'dev' })
  hub.onAccepted = () => { hub.requests[0]!.ExpirationDate = '2020-01-01' }
  await orgs().create('old')
  hub.onAccepted = () => {}
  await orgs().create('dev')
  expect(await orgs().prune()).toEqual({ removed: ['old'], failed: [] })
  expect(orgs().list()).toMatchObject([{ name: 'dev', state: 'created' }])
  expect(await orgs().prune({ includeActive: true })).toEqual({ removed: ['dev'], failed: [] })
  expect(hub.requests.map(request => request.Status)).toEqual(['Active', 'Deleted'])
  expect(orgs().list()).toMatchObject([{ name: 'dev', state: 'not created' }])
})

it('removes a name even when it cannot delete the scratch org behind it', async () => {
  await orgs().scratch('mine', { config: 'dev' })
  await orgs().create('mine')
  await orgs().setDefault('mine')
  vi.spyOn(hub, 'delete').mockRejectedValue(new Error('gone'))
  await orgs().remove('mine')
  expect(orgs().list().map(({ name }) => name)).toEqual(['dev'])
  expect(orgs().default).toBeUndefined()
  await expect(orgs().remove('dev')).rejects.toEqual(failure('ORG_NOT_CREATED'))
})

it('shares a global name with every project, and prefers the name of a project', async () => {
  const connect = vi.spyOn(Org, 'connect').mockImplementation(async username => ({ identity: { username } }) as never)
  try {
    const nowhere = new ProjectOrgs(undefined, new Map())
    await nowhere.connect('customer', 'shared@example.com')
    expect(orgs().list()).toMatchObject([{ name: 'customer', isGlobal: true, username: 'shared@example.com' }, { name: 'dev' }])
    await orgs().connect('customer', async () => 'own@example.com')
    expect(await orgs().username('customer')).toBe('own@example.com')
    await orgs().remove('customer')
    expect(await orgs().username('customer')).toBe('shared@example.com')
    await expect(orgs().remove('customer')).rejects.toEqual(failure('ORG_IS_GLOBAL'))
    await orgs().remove('customer', { global: true })
    expect(nowhere.list()).toEqual([])
  } finally {
    connect.mockRestore()
  }
})

it('starts no login for a name that a scratch org has', async () => {
  const logIn = vi.fn(async () => 'admin@example.com')
  await expect(orgs().connect('dev', logIn)).rejects.toEqual(failure('ORG_EXISTS'))
  expect(logIn).not.toHaveBeenCalled()
})

it('asks the org for a login URL', async () => {
  const { org, received, close } = await localOrg(() => ({ frontdoor_uri: 'https://example.com/once' }))
  try {
    expect(await loginUrl(org)).toBe('https://example.com/once')
    expect(received).toMatchObject([{ method: 'GET', path: '/services/oauth2/singleaccess' }])
  } finally {
    await close()
  }
})

it('logs in to a new org again when its address does not work yet', async () => {
  let attempts = 0
  hub.onFinish = () => { if (++attempts === 1) throw new Error('Error authenticating with auth code due to: TypeError::fetch failed') }
  await orgs().create('dev')
  expect(orgs().list()).toMatchObject([{ state: 'created' }])
  expect([attempts, hub.requests.length]).toEqual([2, 1])
})
