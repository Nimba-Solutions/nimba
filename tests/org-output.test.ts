import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as timers from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { orgCommands } from '../src/cli/org.js'
import { orgUsername } from '../src/cli/org-output.js'
import * as devHub from '../src/orgs/dev-hub.js'
import { Project } from '../src/project.js'

// Keep the simulated Salesforce transport in the process that owns the spies.
vi.mock('../src/daemon/sdk.js', () => import('../src/project.js'))
import { Org } from '../src/salesforce/org.js'
import { localOrg } from './server.js'

vi.mock('node:timers/promises', { spy: true })

let dir: string
let project: Project
let stdout: string
let stderr: string
let close: () => Promise<unknown>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nimba-org-output-'))
  for (const variable of ['HOME', 'USERPROFILE']) vi.stubEnv(variable, dir)
  await mkdir(join(dir, 'orgs'))
  await writeFile(join(dir, 'orgs/release.json'), '{"edition":"Enterprise"}')
  await writeFile(join(dir, 'nimba.yml'), [
    'project: { name: Demo }',
    'orgs: { scratch: { release: { setup_flow: dependencies } } }',
    'flows: { dependencies: { steps: { 1: { task: update_dependencies } } } }',
  ].join('\n'))
  vi.spyOn(devHub, 'openDevHub').mockResolvedValue({
    username: 'hub',
    request: async () => 'request-id',
    finish: async () => {},
    delete: async () => {},
    find: async () => undefined,
    read: async () => ({ Status: 'Active', ScratchOrg: 'org', SignupUsername: 'user', ExpirationDate: '2999-01-01', ErrorCode: null }),
  })
  const server = await localOrg(() => undefined)
  close = server.close
  vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
  project = await Project.load(dir)
  vi.spyOn(Project, 'load').mockResolvedValue(project)
  stdout = stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += stripVTControlCharacters(String(chunk)); return true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function command(...args: string[]) {
  const program = new Command()
  orgCommands(program)
  return program.parseAsync(['org', ...args], { from: 'user' })
}

it('shows scratch phases and setup steps without raw flow runner messages', async () => {
  await command('create', 'release')
  expect(stderr).toContain('Demo  /  org create release')
  expect(stderr).toContain('✓ 1  Request scratch org')
  expect(stderr).toContain('✓ 2  Sign in and apply settings')
  expect(stderr).toContain('Expires 2999-01-01')
  expect(stderr).toContain('3  dependencies')
  expect(stderr).toContain('   ✓ update_dependencies')
  expect(stderr.match(/org create release/g)).toHaveLength(1)
  expect(stderr).toContain('✓ 3 done')
  expect(stderr).not.toMatch(/Executing step|Running setup flow/)
  await command('delete', 'release')
  expect(stderr).toMatch(/org delete release\n✓ Completed/)
})

it('keeps implicit scratch org creation out of script output', async () => {
  expect(await orgUsername(project, project.orgs, 'release')).toBe('user')
  expect(stdout).toBe('')
  expect(stderr).toContain('✓ update_dependencies')
})

it('keeps the JSON event stream separate from terminal output', async () => {
  await command('create', 'release', '--json')
  expect(stderr).toBe('')
  const rows = stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(rows).toContainEqual(expect.objectContaining({ event: 'step.end', path: '3/1', name: 'update_dependencies', status: 'done' }))
  expect(rows.at(-1)).toMatchObject({ event: 'run.end', success: true, counts: { done: 3 } })
})

it('reports pruned orgs once and keeps the quiet command free of progress messages', async () => {
  await command('create', 'release', '--quiet')
  expect(stderr).not.toContain('◉')
  expect(stdout).toBe('')
  await command('prune', '--include-active')
  expect(stdout).toContain('Removed release.')
  expect(stderr).toMatch(/org prune\n✓ Completed/)
  expect(project.orgs.list()[0]?.state).toBe('not created')
})

it('reports an unsuccessful setup and leaves the org available for inspection', async () => {
  vi.mocked(Org.connect).mockRejectedValueOnce(new Error('Connection failed'))
  await expect(command('create', 'release')).rejects.toMatchObject({ code: 'SETUP_FLOW_FAILED' })
  expect(stderr).toContain('× 2 done · 1 failed')
  expect(stderr).toContain('× 3  dependencies')
  expect(stderr).not.toContain('✓ Completed')
  expect(project.orgs.list()[0]?.state).toBe('created')
})

it.each([false, true])('shows request IDs only in verbose output (verbose %s)', async verbose => {
  const hub = await devHub.openDevHub()
  vi.mocked(timers.setTimeout).mockResolvedValueOnce(undefined)
  vi.spyOn(hub, 'read').mockResolvedValueOnce({
    Status: 'New', ScratchOrg: null, SignupUsername: null, ExpirationDate: null, ErrorCode: null,
  })
  await command('create', 'release', ...verbose ? ['--verbose'] : [])
  expect(stderr).toContain('Queued')
  expect(stderr.includes('Request request-id · New')).toBe(verbose)
})
