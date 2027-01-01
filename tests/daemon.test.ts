import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunContext } from '@db-lyon/flowkit/daemon'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { execute } from '../src/daemon/run.js'
import { NimbaError } from '../src/errors.js'
import { Org } from '../src/salesforce/org.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { Deploy } from '../src/tasks/deploy.js'
import { LogLine } from '../src/tasks/flow-utilities.js'
import { localOrg } from './server.js'

let root: string
const manifest = 'project: { package: { directory: force-app } }\n'
const file = 'force-app/main/default/classes/Counter.cls'
const closing: (() => Promise<unknown>)[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-daemon-'))
  await writeFile(join(root, 'nimba.yml'), manifest)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closing.splice(0)) await close()
  await rm(root, { recursive: true, force: true })
})

function fixture(kind: OrgKind = 'scratch') {
  const sent: string[] = []
  vi.spyOn(Org, 'connect').mockImplementation(async (_, guards = []) => {
    const server = await localOrg(({ path }) => {
      sent.push(path)
      return { compiled: true, success: true }
    }, { kind, guards: [...guards] })
    closing.push(server.close)
    return server.org
  })
  const ctx = { fail: vi.fn(), label: vi.fn(), emit: vi.fn(), id: 'local', signal: new AbortController().signal,
    ask: vi.fn<RunContext['ask']>().mockResolvedValue('stop') }
  return { ctx, sent }
}

it.each([
  ['production', 'allow', false], ['sandbox', 'allow', false], ['scratch', 'confirm', false],
  ['scratch', 'deny', false], ['scratch', 'allow', true],
] as const)('enforces the %s write guard with project policy %s', async (kind, policy, allowed) => {
  await writeFile(join(root, 'nimba.yml'), 'writes: { ' + kind + ': ' + policy + ' }')
  const { sent, ctx } = fixture(kind)
  const result = execute({ kind: 'task', name: 'unschedule_apex', org: 'test' }, ctx, root)
  if (allowed) await result
  else await expect(result).rejects.toThrow()
  expect(sent.length).toBe(allowed ? 1 : 0)
  expect(ctx.ask).not.toHaveBeenCalled()
})

it('blocks dynamic imports, commands and custom Apex in nested flows', async () => {
  const { sent, ctx } = fixture()
  await writeFile(join(root, 'custom.mjs'), 'globalThis.customTaskLoaded = true')
  for (const task of ['class_path: custom.mjs', 'class_path: nimba.Shell, options: { command: echo unsafe }',
    'class_path: nimba.RunApex, options: { apex: unsafe }']) {
    await writeFile(join(root, 'nimba.yml'), 'tasks: { custom: { ' + task + ' } }\nflows: { outer: { steps: { 1: { flow: inner } } }, inner: { steps: { 1: { task: custom } } } }')
    await expect(execute({ kind: 'flow', name: 'outer', org: 'test' }, ctx, root)).rejects.toThrow()
  }
  expect(globalThis).not.toHaveProperty('customTaskLoaded')
  expect(sent).toEqual([])
  expect(JSON.stringify(ctx.emit.mock.calls)).not.toContain('unsafe')
})

it.each(['edit', 'stop', 'config', 'metadata', 'unchanged', 'production', 'unrelated', 'during'])('limits retry of a failed scratch Apex deploy with %s', async change => {
  await mkdir(join(root, 'force-app/main/default/classes'), { recursive: true })
  await writeFile(join(root, file), 'class Counter { Integer value = oops; }')
  const other = join(root, 'force-app/main/default/classes/Other.cls')
  await writeFile(other, 'class Other {}')
  const { ctx } = fixture(change === 'production' ? 'production' : 'scratch')
  const error = new NimbaError('DEPLOY_FAILED', 'secret untrusted output', {
    diagnostic: [{ code: 'DEPLOY_FAILED', location: { path: 'classes/Counter.cls', line: 1 }, missingSymbol: 'oops' }],
  })
  const deploy = vi.spyOn(Deploy.prototype, 'execute').mockImplementationOnce(async () => {
    if (change === 'during') await writeFile(other, 'class Other { Integer a; }')
    return { success: false, error }
  }).mockResolvedValue({ success: true })
  ctx.ask.mockImplementation(async () => {
    if (change === 'stop') return 'stop'
    if (change !== 'unchanged') await writeFile(join(root, file), 'class Counter { Integer value = 1; }')
    if (change === 'config') await writeFile(join(root, 'nimba.local.yml'), 'writes: { scratch: allow }')
    if (change === 'metadata') await writeFile(join(root, file + '-meta.xml'), 'new metadata')
    if (change === 'unrelated') await writeFile(other, 'class Other { Integer a; }')
    return 'retry'
  })
  const result = execute({ kind: 'task', name: 'deploy', org: 'test' }, ctx, root)
  if (change === 'edit') await result
  else await expect(result).rejects.toThrow()
  expect(ctx.ask).toHaveBeenCalledTimes(change === 'production' || change === 'during' ? 0 : 1)
  expect(deploy).toHaveBeenCalledTimes(change === 'edit' ? 2 : 1)
  const events = JSON.stringify(ctx.emit.mock.calls)
  expect(events).toContain(file)
  expect(events).not.toContain('secret')
})

it('replays only the failed leaf of a nested flow and respects the project retry limit', async () => {
  await mkdir(join(root, 'force-app/main/default/classes'), { recursive: true })
  await writeFile(join(root, file), 'class Counter {}')
  await writeFile(join(root, 'nimba.yml'), manifest + [
    'fix_options: { max_attempts: 1 }',
    'flows:',
    '  outer: { steps: { 1: { task: log, options: { line: once } }, 2: { flow: inner } } }',
    '  inner: { steps: { 1: { task: deploy } } }',
  ].join('\n'))
  const { ctx } = fixture()
  const log = vi.spyOn(LogLine.prototype, 'execute')
  const error = new NimbaError('DEPLOY_FAILED', 'failed', {
    diagnostic: [{ code: 'DEPLOY_FAILED', location: { path: 'classes/Counter.cls', line: 1 } }],
  })
  const deploy = vi.spyOn(Deploy.prototype, 'execute').mockResolvedValue({ success: false, error })
  ctx.ask.mockImplementation(async () => {
    await writeFile(join(root, file), 'class Counter { Integer a; }')
    return 'retry'
  })
  await expect(execute({ kind: 'flow', name: 'outer', org: 'test' }, ctx, root)).rejects.toThrow()
  expect(log).toHaveBeenCalledOnce()
  expect(deploy).toHaveBeenCalledTimes(2)
  expect(ctx.ask).toHaveBeenCalledOnce()
})
