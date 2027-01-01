import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import type { RunContext } from '@db-lyon/flowkit/daemon'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { sfCommand } from '../src/daemon/bridge-transports.js'
import { orgAction } from '../src/daemon/org-actions.js'
import { Project } from '../src/project.js'
import { defaultPolicy, writePolicy } from '../src/salesforce/guards.js'
import { runInTerminal, runTool } from '../src/tasks/external-tool.js'
import { RunApex } from '../src/tasks/run-apex.js'
import { localOrg, records } from './server.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nimba-policy-'))
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, dir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

function deny(effect: 'scripts' | 'apex') {
  vi.stubEnv('NIMBA_POLICY', JSON.stringify({ [effect]: 'deny' }))
}

it('blocks commands and dynamic task imports while allowing built-in task inspection', async () => {
  deny('scripts')
  await writeFile(join(dir, 'nimba.yml'), 'tasks: { custom: { class_path: local } }')
  await writeFile(join(dir, 'local.js'), "throw new Error('module evaluated')")
  const project = await Project.load(dir)
  const runner = await project.runner()
  expect(await runner.describeTask('command')).toMatchObject({ name: 'command' })
  await expect(runner.describeTask('custom')).rejects.toThrow('scripts denied')
  expect((await project.runTask('command', { command: 'echo hello' })).error).toMatchObject({ code: 'POLICY_DENIED' })
})

it('blocks external tools in the terminal and in tasks', async () => {
  deny('scripts')
  const tool = { command: 'nimba-test-tool', install: 'test' }
  await expect(runTool(tool, { args: [] }, { logger: noopLogger, projectDir: process.cwd() })).rejects.toThrow('scripts denied')
  await expect(runInTerminal(tool, { args: [] })).rejects.toThrow('scripts denied')
})

it('blocks a registered Salesforce CLI command before requesting org write access', async () => {
  deny('scripts')
  const confirm = vi.fn(async () => false)
  const server = await localOrg(() => records(), { kind: 'production', guards: [writePolicy(defaultPolicy, confirm)] })
  onTestFinished(async () => { await server.close() })
  const command = sfCommand({ executable: join(tmpdir(), 'sf.js'), command: ['org', 'display'], flags: {} })
  await expect(command(server.org, {})).rejects.toThrow('scripts denied')
  expect(confirm).not.toHaveBeenCalled()
})

it('blocks the org REPL, file and inline program before starting a child process', async () => {
  deny('scripts')
  const ctx: RunContext = { id: 'test', signal: new AbortController().signal, label: vi.fn(), fail: vi.fn(), emit: vi.fn(), ask: async () => 'stop' }
  const callbacks = { call: vi.fn(), notify: vi.fn() }
  for (const options of [{}, { script: 'test.mjs' }, { code: '1' }]) {
    await expect(orgAction({ kind: 'shell', username: 'test', name: 'test', terminal: false, ...options }, ctx, callbacks))
      .rejects.toThrow('scripts denied')
  }
  expect(callbacks.call).not.toHaveBeenCalled()
})

it('blocks anonymous Apex from a task or the Tooling API without blocking a query', async () => {
  deny('apex')
  const server = await localOrg(() => records())
  onTestFinished(async () => { await server.close() })
  const task = new RunApex({ org: server.org, logger: noopLogger, projectDir: process.cwd() }, { apex: 'run();' })
  expect((await task.run()).error).toMatchObject({ code: 'POLICY_DENIED' })
  await expect(server.org.connection.tooling.executeAnonymous('run();')).rejects.toThrow('apex denied')
  await expect(server.org.connection.request({ method: 'POST', url: '/services/Soap/s/64.0',
    body: '<soap:Body><apex:executeAnonymous><String>run();</String></apex:executeAnonymous></soap:Body>' }))
    .rejects.toThrow('apex denied')
  expect(server.received).toEqual([])
  expect(await server.org.query('SELECT Id FROM User')).toEqual([])
  expect(server.received).toHaveLength(1)
})
