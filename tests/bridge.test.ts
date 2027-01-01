import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { OrgBridge } from '../src/daemon/bridge.js'
import { bridgeConfigPath, loadBridge } from '../src/daemon/bridge-config.js'
import { Project } from '../src/project.js'
import { OrgSessions } from '../src/salesforce/sessions.js'
import { localOrg, records } from './server.js'

let root: string
let project: Project
let config: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-bridge-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  const directory = join(root, 'checkout')
  await mkdir(directory)
  await writeFile(join(directory, 'nimba.yml'), 'tasks: {}')
  project = await Project.load(directory)
  config = bridgeConfigPath(directory)
  expect(config.startsWith(root)).toBe(true)
  await mkdir(dirname(config), { recursive: true })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function register(actions: unknown[]) {
  await writeFile(config, JSON.stringify({ actions }), { mode: 0o600 })
}

it('only exposes native query by default and validates both directions', async () => {
  const server = await localOrg(({ soql }) => soql?.includes('Account') ? records({ Id: '001' }) : { records: [] })
  try {
    await writeFile(join(project.directory, 'bridge.json'), JSON.stringify({ actions: [{ name: 'untrusted' }] }))
    const bridge = await loadBridge(project)
    expect(bridge.list()).toEqual([{ name: 'query', transport: 'native', effect: 'read' }])
    const query = { soql: 'SELECT Id FROM Account', tooling: true }
    await expect(bridge.invoke(server.org, 'untrusted', {})).rejects.toMatchObject({ code: 'BRIDGE_UNKNOWN' })
    await expect(bridge.invoke(server.org, 'query', { ...query, path: 'elsewhere' })).rejects.toMatchObject({ code: 'BRIDGE_INPUT' })
    expect(server.received).toHaveLength(0)
    expect(await bridge.invoke(server.org, 'query', query)).toEqual({ records: [{ Id: '001' }], totalSize: 1 })
    expect(server.received[0]?.path).toContain('/tooling/query')
    await expect(bridge.invoke(server.org, 'query', { soql: 'SELECT Id FROM Contact' })).rejects.toMatchObject({ code: 'BRIDGE_OUTPUT' })
  } finally { await server.close() }
})

it('applies action guards before native code and rejects duplicate registration', async () => {
  const server = await localOrg(() => records())
  try {
    const run = vi.fn(async () => 42)
    const bridge = new OrgBridge([{ name: 'read-only', async before(ctx) {
      if (ctx.writes) throw new Error('read only')
    } }])
    const action = { name: 'update', effect: 'write', input: z.strictObject({}), output: z.number(), run } as const
    bridge.native(action)
    expect(() => bridge.native(action)).toThrow()
    await expect(bridge.invoke(server.org, 'update', {})).rejects.toThrow('read only')
    expect(run).not.toHaveBeenCalled()
  } finally { await server.close() }
})

it('runs only the approved plugin command with fixed target and JSON flags, without inheriting secrets', async () => {
  const executable = join(root, 'sf.js')
  await writeFile(executable, `
    console.log(JSON.stringify({ status: process.argv.includes('--format=fail') ? 1 : 0,
      result: {args: process.argv.slice(2), secret: process.env.NIMBA_AI_KEY} }))
  `)
  vi.stubEnv('NIMBA_AI_KEY', 'private')
  await register([{ name: 'sf_check', transport: 'sf', effect: 'write', executable, command: ['example', 'check'],
    flags: { format: { flag: 'format', choices: ['short', 'fail'] } } }])
  const server = await localOrg(() => records(), { kind: 'sandbox' })
  try {
    const denied = await loadBridge(project)
    await expect(denied.invoke(server.org, 'sf_check', { format: 'short' })).rejects.toMatchObject({ code: 'WRITE_DECLINED' })
    const confirm = vi.fn(async () => true)
    const bridge = await loadBridge(project, { confirm })
    for (const args of [{ format: '--target-org=foo' }, { format: 'short', command: 'other' }]) {
      await expect(bridge.invoke(server.org, 'sf_check', args)).rejects.toMatchObject({ code: 'BRIDGE_INPUT' })
    }
    expect(confirm).not.toHaveBeenCalled()
    expect(await bridge.invoke(server.org, 'sf_check', { format: 'short' })).toEqual({
      args: ['example', 'check', '--json', '--target-org=admin@example.com', '--format=short'],
    })
    expect(confirm).toHaveBeenCalledOnce()
    await expect(bridge.invoke(server.org, 'sf_check', { format: 'fail' })).rejects.toMatchObject({ code: 'BRIDGE_CLI' })
  } finally { await server.close() }
})

it('refuses executables in the checkout and checks the org policy even for a plugin marked read', async () => {
  const spec = { name: 'sf_show', effect: 'read', transport: 'sf', command: ['example', 'show'] }
  const executable = join(project.directory, 'sf.js')
  await writeFile(executable, '')
  await register([{ ...spec, executable }])
  await expect(loadBridge(project)).rejects.toMatchObject({ code: 'BRIDGE_CONFIG' })
  const installed = join(root, 'sf.js')
  await writeFile(installed, 'process.exit(1)')
  await register([{ ...spec, executable: installed }])
  const server = await localOrg(() => records(), { kind: 'production' })
  try {
    vi.spyOn(OrgSessions, 'open').mockResolvedValue(server.org)
    const bridge = await loadBridge(project)
    const org = await bridge.connect(server.org.identity.username)
    await expect(bridge.invoke(org, 'sf_show', {})).rejects.toMatchObject({ code: 'WRITE_DECLINED' })
  } finally { await server.close() }
})

it('negotiates MCP and calls only the registered tool on the connected org through request guards', async () => {
  const before = vi.fn(async () => {})
  const server = await localOrg(({ body }) => {
    if (!body.id) return new Response(null, { status: 202 })
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
      : { content: [{ type: 'text', text: 'ok' }] }
    return { id: body.id, jsonrpc: '2.0', result }
  }, { guards: [{ name: 'trace', before }] })
  const spec = { name: 'hosted_find', transport: 'hosted', effect: 'read', path: '/services/mcp/list',
    tool: 'list', parameters: { count: 'integer' } }
  try {
    for (const path of ['https://example.org/', '//elsewhere', '/services/mcp/../bad', '/services/mcp?a=1']) {
      await register([{ ...spec, path }])
      await expect(loadBridge(project)).rejects.toThrow()
    }
    await register([spec])
    const bridge = await loadBridge(project)
    await expect(bridge.invoke(server.org, 'hosted_find', { count: 1, tool: 'other' })).rejects.toThrow()
    expect(before).not.toHaveBeenCalled()
    expect(await bridge.invoke(server.org, 'hosted_find', { count: 1 })).toMatchObject({ content: [{ text: 'ok' }] })
    expect(before).toHaveBeenCalledTimes(3)
    expect(server.received.every(item => item.path === spec.path)).toBe(true)
    expect(server.received[2]?.body.params).toEqual({ name: 'list', arguments: { count: 1 } })
  } finally { await server.close() }
})
