import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bridgeConfigPath, loadBridge } from '../src/daemon/bridge-config.js'
import { Project } from '../src/project.js'
import type { OrgRequest } from '../src/salesforce/requests.js'
import { localOrg, type Received } from './server.js'

const domain = 'https://test.my.salesforce.com'
const userInfo = '/services/oauth2/userinfo'
const endpoint = 'https://api.salesforce.com/platform/mcp/v1/sandbox/platform/sf-metadata-grounding'
const content = [{ type: 'text', text: 'CustomField' }]
const search = { query: 'expiry', metadataType: 'CustomField' }
const before = vi.fn(async (_request: OrgRequest) => {})
let root: string, directory: string, config: string, tokenPath: string
let project: Project
let server: Awaited<ReturnType<typeof localOrg>>
let tools: ReturnType<typeof catalog>
let account: { organization_id: string; preferred_username: string }
let outbound: Request[]
let redirect: string | undefined

function catalog() {
  const string = { type: 'string' }
  function tool(name: string, properties: object = {}) {
    return { name, description: name, annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } }
  }
  return [
    tool('describe_metadata'),
    tool('search_metadata', { query: string, metadataType: string }),
    tool('query_metadata', { metadataIdentifiers: { type: 'array', items: string } }),
    tool('delete_metadata'),
  ]
}

function reply({ path, body }: Received) {
  if (path === userInfo) return account
  if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (body?.id == null) return new Response(null, { status: 405 })
  const result = body.method === 'initialize'
    ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
    : body.method === 'tools/list' ? { tools } : { content }
  return { id: body.id, jsonrpc: '2.0', result }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-grounding-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  directory = join(root, 'checkout')
  await mkdir(directory)
  await writeFile(join(directory, 'nimba.yml'), 'tasks: {}')
  project = await Project.load(directory)
  config = bridgeConfigPath(directory)
  expect(config.startsWith(root)).toBe(true)
  await mkdir(dirname(config), { recursive: true })
  tokenPath = config + '.oauth.json'
  await writeFile(tokenPath, JSON.stringify({ access_token: 'dedicated-mcp-token' }), { mode: 0o600 })
  tools = catalog()
  before.mockClear()
  server = await localOrg(reply, { guards: [{ name: 'trace', before }] })
  const { connection, identity } = server.org
  const local = connection.instanceUrl
  connection.instanceUrl = domain
  account = { organization_id: identity.orgId, preferred_username: identity.username }
  outbound = []
  redirect = undefined
  const send = fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    outbound.push(request)
    if (request.url !== domain + userInfo && request.url !== endpoint) throw new Error('Unexpected Salesforce endpoint')
    if (request.url === redirect) return Response.redirect('https://invalid.example/', 307)
    return send(local + new URL(request.url).pathname, {
      method: request.method, headers: request.headers, signal: request.signal, redirect: 'error',
      body: await request.text() || undefined,
    })
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await server.close()
  await rm(root, { recursive: true, force: true })
})

const discover = (signal?: AbortSignal) => server.org.discoverGrounding(directory, tokenPath, signal)
async function pin() {
  const { metadataGrounding } = await discover()
  await writeFile(config, JSON.stringify({ actions: [], metadataGrounding }), { mode: 0o600 })
  return loadBridge(project)
}

it('withholds credentials echoed in tool descriptions or results', async () => {
  const bridge = await pin()
  tools[0]!.description = 'dedicated-mcp-token'
  await expect(discover()).rejects.toMatchObject({ code: 'GROUNDING_CONTRACT' })
  tools = catalog()
  content.push({ type: 'text', text: 'dedicated-mcp-token' })
  try {
    await expect(bridge.invoke(server.org, 'hosted_describe_metadata', {})).rejects.toMatchObject({ code: 'GROUNDING_RESULT' })
  } finally {
    content.pop()
  }
})

it('exposes only pinned read tools, uses the dedicated grant and guards every HTTP request', async () => {
  const { org, received } = server
  const unpinned = await loadBridge(project)
  expect(unpinned.list().map(a => a.name)).toEqual(['query'])
  const bridge = await pin()
  expect(await readFile(config, 'utf8')).not.toContain('dedicated-mcp-token')
  expect(bridge.list().filter(a => a.transport === 'hosted').map(a => a.name).sort())
    .toEqual(['hosted_describe_metadata', 'hosted_query_metadata', 'hosted_search_metadata'])
  expect(received.some(r => r.body?.method === 'tools/call')).toBe(false)
  const args = { describe_metadata: {}, search_metadata: search, query_metadata: { metadataIdentifiers: [org.identity.orgId + '::field'] } }
  for (const [name, input] of Object.entries(args)) {
    expect(await bridge.invoke(org, 'hosted_' + name, input)).toMatchObject({ content })
    expect(received.filter(r => r.body?.method === 'tools/call').at(-1)?.body.params).toEqual({ name, arguments: input })
  }
  expect(received.filter(r => r.body?.method === 'tools/call')).toHaveLength(3)
  expect(before).toHaveBeenCalledTimes(outbound.length)
  for (const [request] of before.mock.calls) expect(request).toMatchObject({ writes: false, org: org.identity })
  for (const request of outbound) {
    expect(request.redirect).toBe('error')
    expect(request.headers.get('authorization')).toBe('Bearer dedicated-mcp-token')
  }
})

it('rejects unknown tools, caller overrides and cancellation before network access', async () => {
  const bridge = await pin()
  const { org } = server
  outbound.length = 0
  await expect(bridge.invoke(org, 'hosted_delete_metadata', {})).rejects.toMatchObject({ code: 'BRIDGE_UNKNOWN' })
  for (const extra of [{ url: domain }, { tool: 'delete_metadata' }, { access_token: 'other' }]) {
    await expect(bridge.invoke(org, 'hosted_search_metadata', { ...search, ...extra })).rejects.toMatchObject({ code: 'BRIDGE_INPUT' })
  }
  await expect(bridge.invoke(org, 'hosted_query_metadata', { metadataIdentifiers: ['00D000000000002::field'] }))
    .rejects.toMatchObject({ code: 'GROUNDING_INPUT' })
  await expect(bridge.invoke(org, 'hosted_describe_metadata', {}, AbortSignal.abort())).rejects.toThrow()
  await expect(discover(AbortSignal.abort())).rejects.toThrow()
  expect(outbound).toHaveLength(0)
})

it('rejects a changed target before using the stored grant', async () => {
  const bridge = await pin()
  outbound.length = 0
  server.org.identity.username = 'other@example.com'
  await expect(bridge.invoke(server.org, 'hosted_describe_metadata', {})).rejects.toMatchObject({ code: 'GROUNDING_TARGET' })
  expect(outbound).toHaveLength(0)
})

it('keeps credentials away from lookalike domains and untrusted project files', async () => {
  const file = join(directory, 'oauth.json')
  await writeFile(file, JSON.stringify({ access_token: 'other-token' }), { mode: 0o600 })
  await expect(server.org.discoverGrounding(directory, file)).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
  server.org.connection.instanceUrl = domain + '.example.org'
  await expect(discover()).rejects.toMatchObject({ code: 'GROUNDING_DOMAIN' })
  expect(outbound).toHaveLength(0)
})

it('stops before discovery if the guard denies the request or the login belongs to another org', async () => {
  before.mockRejectedValueOnce(new Error('denied'))
  await expect(discover()).rejects.toThrow()
  expect(outbound).toHaveLength(0)
  account.organization_id = '00D000000000002'
  await expect(discover()).rejects.toMatchObject({ code: 'GROUNDING_IDENTITY' })
  expect(outbound.map(r => r.url)).toEqual([domain + userInfo])
})

it.each([domain + userInfo, endpoint])('refuses redirects at %s', async url => {
  redirect = url
  await expect(discover()).rejects.toThrow()
  expect(outbound.at(-1)?.url).toBe(url)
  expect(outbound.at(-1)?.redirect).toBe('error')
})

it('checks the pinned contract again before sending tool arguments', async () => {
  const bridge = await pin()
  tools[1]!.inputSchema.properties = { query: { type: 'integer' }, metadataType: { type: 'string' } }
  await expect(bridge.invoke(server.org, 'hosted_search_metadata', search)).rejects.toMatchObject({ code: 'GROUNDING_CONTRACT' })
  expect(server.received.some(r => r.body?.method === 'tools/call')).toBe(false)
})

it('enforces both the local argument rules and the advertised schema for a single registered tool', async () => {
  tools = tools.filter(t => t.name === 'search_metadata')
  tools[0]!.inputSchema.properties = { query: { type: 'string' }, metadataType: { enum: ['CustomObject'] } }
  const bridge = await pin()
  expect(bridge.list().map(t => t.name)).toEqual(['query', 'hosted_search_metadata'])
  await expect(bridge.invoke(server.org, 'hosted_search_metadata', search)).rejects.toMatchObject({ code: 'GROUNDING_INPUT' })
  expect(server.received.some(r => r.body?.method === 'tools/call')).toBe(false)
})

it.each([{ readOnlyHint: false }, { destructiveHint: true }])('rejects unsafe tool annotations %o', async annotations => {
  Object.assign(tools[0]!.annotations, annotations)
  await expect(discover()).rejects.toMatchObject({ code: 'GROUNDING_CONTRACT' })
})
