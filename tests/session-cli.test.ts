import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionCommands } from '../src/cli/session.js'

const { authority, inspect } = vi.hoisted(() => ({ authority: vi.fn(), inspect: vi.fn() }))
vi.mock('../src/daemon/client.js', () => ({ connect: async () => ({ authority, inspect }) }))

let root: string, project: string, file: string, stdout: string, stderr: string
const issued = { id: 'test-session', token: 'private-test-token' }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-session-'))
  project = join(root, 'checkout')
  await mkdir(join(project, '.git'), { recursive: true })
  file = join(root, 'token')
  stdout = stderr = ''
  vi.spyOn(process, 'cwd').mockReturnValue(project)
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  authority.mockReset()
  inspect.mockReset()
  await rm(root, { recursive: true, force: true })
})

async function run(...args: string[]) {
  const cli = new Command().exitOverride().enablePositionalOptions()
  sessionCommands(cli)
  await cli.parseAsync(['session', ...args], { from: 'user' })
}

it.each([
  ['read', '1', 60_000], ['plan', undefined, 3_600_000], ['execute', '43200', 2_592_000_000],
] as const)('saves only the %s bearer in a private file', async (mode, minutes, ttlMs) => {
  authority.mockResolvedValue(issued)
  await run('issue', mode, '--file', file, ...minutes ? ['--minutes', minutes, '--json'] : [])
  expect(authority).toHaveBeenCalledWith({ kind: 'issue', mode, ttlMs })
  expect(await readFile(file, 'utf8')).toBe(issued.token)
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(stdout)).toMatchObject({ id: issued.id, mode })
  expect(stdout + stderr).not.toContain(issued.token)
})

it('sets a shared allowance and hands off the workspace using the current lease ID', async () => {
  authority.mockResolvedValue(issued)
  await expect(run('issue', 'plan', '--file', file, '--max-runs', '2')).rejects.toMatchObject({ code: 'SESSION_LIMIT' })
  await expect(run('issue', 'execute', '--file', file, '--max-runs', '0')).rejects.toMatchObject({ code: 'SESSION_LIMIT' })
  await expect(run('reserve', 'worker', '--minutes', '1441')).rejects.toMatchObject({ code: 'SESSION_DURATION' })
  await run('issue', 'execute', '--file', file, '--max-runs', '2')
  await run('budget')
  await run('reserve', 'worker', '--minutes', '5')
  await run('leases')
  await run('transfer', 'lease', 'next')
  await run('release', 'new-lease')
  expect(authority.mock.calls.map(([input]) => input)).toEqual([
    { kind: 'issue', mode: 'execute', maxRuns: 2, ttlMs: 3600000 },
    { kind: 'budget' }, { kind: 'reserve', actor: 'worker', resource: 'workspace', ttlMs: 300000 },
    { kind: 'leases' }, { kind: 'transfer', id: 'lease', actor: 'next' }, { kind: 'release', id: 'new-lease' },
  ])
})

it('refuses existing files and paths into the checkout before issuing a bearer', async () => {
  await writeFile(file, 'existing')
  await symlink(project, join(root, 'alias'), 'junction')
  for (const path of [file, 'local', join(root, 'alias', 'token'), join(root, 'missing', 'token')]) {
    await expect(run('issue', 'execute', '--file', path)).rejects.toMatchObject({ code: 'SESSION_FILE' })
  }
  expect(authority).not.toHaveBeenCalled()
  expect(await readFile(file, 'utf8')).toBe('existing')
})

it('cleans up the reservation when the daemon rejects issuance', async () => {
  authority.mockRejectedValue(new Error('not owner'))
  await expect(run('issue', 'read', '--file', file)).rejects.toThrow('not owner')
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('revokes a session when another file replaces its reservation', async () => {
  authority.mockResolvedValue(null).mockImplementationOnce(async () => {
    await rename(file, file + '.old')
    await writeFile(file, 'other file')
    return issued
  })
  await expect(run('issue', 'execute', '--file', file)).rejects.toMatchObject({ code: 'SESSION_FILE' })
  expect(authority).toHaveBeenLastCalledWith({ kind: 'revoke', id: issued.id })
  expect(await readFile(file + '.old', 'utf8')).toBe('')
  expect(await readFile(file, 'utf8')).toBe('other file')
  expect(stdout + stderr).not.toContain(issued.token)
})

it('rejects invalid arguments before contacting the daemon', async () => {
  for (const minutes of ['0', '1.5', '43201', '1e2']) {
    await expect(run('issue', 'plan', '--file', file, '--minutes', minutes)).rejects.toMatchObject({ code: 'SESSION_DURATION' })
  }
  await expect(run('issue', 'owner', '--file', file)).rejects.toThrow()
  await expect(run('issue', 'execute')).rejects.toThrow()
  await expect(run('decide', 'request', 'yes')).rejects.toThrow()
  expect(authority).not.toHaveBeenCalled()
})

it('inspects the flow plan without submitting a run or authorization change', async () => {
  const steps = [{ path: '1', name: 'setup', type: 'flow' }, { path: '1.1', name: 'deploy', type: 'task' }]
  inspect.mockResolvedValue(steps)
  await run('plan', 'dev_org', '--json')
  expect(inspect).toHaveBeenCalledWith({ kind: 'plan', flow: 'dev_org' })
  expect(authority).not.toHaveBeenCalled()
  expect(JSON.parse(stdout)).toEqual(steps)
})

it.each([
  ['task', 'log', undefined], ['flow', 'dev_org', 'dev'],
] as const)('preserves the %s input order used to fingerprint a preview', async (kind, name, org) => {
  const result = { operation: 'start', effect: 'execute', fingerprint: 'sample' }
  authority.mockResolvedValue(result)
  await run('preview', kind, name, ...org ? ['--org', org] : [], '--json')
  const input = org ? { kind, name, org } : { kind, name }
  expect(authority).toHaveBeenCalledExactlyOnceWith({ kind: 'preview', input })
  expect(Object.keys(authority.mock.calls[0]![0].input)).toEqual(Object.keys(input))
  expect(JSON.parse(stdout)).toEqual(result)
})

it.each(['list', 'pending', 'audit', 'whoami', 'revoke'])('forwards %s and prints JSON', async kind => {
  const extra = kind === 'revoke' ? ['s1'] : []
  const result = kind === 'whoami' ? { id: 's1', mode: 'read' } : [{ id: 's1' }]
  authority.mockResolvedValue(result)
  await run(kind, ...extra, '--json')
  expect(authority).toHaveBeenCalledWith(kind === 'revoke' ? { kind, id: 's1' } : { kind })
  expect(JSON.parse(stdout)).toEqual(result)
})

it.each(['once', 'session', 'persistent', 'deny'])('forwards a %s decision', async decision => {
  await run('decide', 'request', decision, '--json')
  expect(authority).toHaveBeenCalledWith({ kind: 'decide', id: 'request', decision })
  expect(JSON.parse(stdout)).toEqual({ id: 'request', decision })
})
