import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DaemonError } from '@db-lyon/flowkit/daemon'
import { Command } from 'commander'
import { afterEach, expect, it, vi } from 'vitest'
import { pluginCommands } from '../src/cli/plugin.js'
import { statusCommand } from '../src/cli/status.js'

const connect = vi.hoisted(() => vi.fn())
vi.mock('../src/daemon/client.js', () => ({ connect }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  connect.mockReset()
})

async function cli(...args: string[]) {
  const output: string[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true })
  try {
    const command = new Command()
    statusCommand(command)
    pluginCommands(command)
    await command.parseAsync(args, { from: 'user' })
    return output.join('')
  } finally { write.mockRestore() }
}

it('never starts the daemon for status or treats access denial as idle', async () => {
  connect.mockRejectedValueOnce(new DaemonError('Stopped', 404)).mockRejectedValueOnce(new DaemonError('Denied', 403))
  expect(JSON.parse(await cli('status', '--json'))).toEqual({ running: false })
  expect(connect).toHaveBeenCalledWith(false)
  await expect(cli('status')).rejects.toThrow('Denied')
})

it('shows active and interrupted runs and recovery actions without sensitive fields', async () => {
  const id = randomUUID()
  const runId = randomUUID()
  connect.mockResolvedValue({
    authority: async ({ kind }: { kind: string }) => {
      if (kind === 'whoami') return { id: 'owner', mode: 'owner', token: 'private' }
      if (kind === 'list') return [{ id, mode: 'execute', expiresAt: Date.now() + 30000, digest: 'private' }]
      return [{ id, actor: id, operation: 'private' }]
    },
    list: async () => [
      { id, state: 'waiting', request: { id, detail: 'private' }, label: 'private' },
      { id: runId, state: 'interrupted' },
    ],
    inspect: async () => [
      { id, runId, kind: 'deploy', state: 'accepted', orgId: 'private' },
      { id, runId, kind: 'apex', state: 'succeeded' },
    ],
  })
  const json = await cli('status', '--json')
  expect(json).not.toContain('private')
  expect(JSON.parse(json)).toMatchObject({
    active: [{ id, request: { id } }], approvals: [{ id }], sessions: [{ id }], jobs: [{ id, state: 'accepted' }],
  })
  const text = await cli('status')
  expect(text).toContain('nimba daemon review ' + runId)
  expect(text).toContain('nimba daemon resume ' + id)
  expect(text).toContain('nimba session pending')
})

it('avoids owner-only queries from delegated sessions and rejects malformed snapshots', async () => {
  const authority = vi.fn().mockResolvedValue({ id: randomUUID(), mode: 'read' })
  const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'private', state: 'running' }])
  connect.mockResolvedValue({ authority, list })
  expect(JSON.parse(await cli('status', '--json'))).not.toHaveProperty('sessions')
  expect(authority).toHaveBeenCalledTimes(1)
  await expect(cli('status')).rejects.toMatchObject({ code: 'INVALID_STATUS' })
})

it('inspects a local manifest without invoking plugin code or granting approval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-candidate-'))
  try {
    await cp('examples/plugins/org-inspector', dir, { recursive: true })
    await writeFile(join(dir, 'main.mjs'), 'throw new Error("Do not import this file")')
    const info = JSON.parse(await cli('plugin', 'inspect', dir, '--json'))
    expect(info).toMatchObject({
      name: 'org-inspector', daemon: true, ui: true, integrity: expect.stringMatching(/^sha256-/),
      permissions: expect.arrayContaining(['actions.register']), flows: ['inspector_intro'],
    })
    expect(connect).not.toHaveBeenCalled()
    await writeFile(join(dir, 'nimba.plugin.yml'), 'name: org-inspector\ncontributes: { ui: ../private.html }')
    await expect(cli('plugin', 'inspect', dir)).rejects.toMatchObject({ code: 'PLUGIN_INSPECT' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('reports only valid package identities from npm search and omits registry text', async () => {
  const item = (name: string, keywords = ['nimba-plugin']) => ({ package: { name, version: '1.0.0', description: '\x1b[2J', keywords } })
  const search = vi.fn().mockResolvedValue(Response.json({ objects: [
    item('other', []), item('@example/verified-name'), item('bad\n'), item('--install'), item('bad/../path'),
  ] }))
  vi.stubGlobal('fetch', search)
  const result = await cli('plugin', 'search', 'example', '--json')
  expect(JSON.parse(result)).toEqual([{ name: '@example/verified-name', version: '1.0.0' }])
  expect(search.mock.calls[0]?.[0].searchParams.get('text')).toBe('keywords:nimba-plugin example')
  await expect(cli('plugin', 'search', 'https://private')).rejects.toMatchObject({ code: 'PLUGIN_SEARCH' })
  expect(search).toHaveBeenCalledTimes(1)
})
