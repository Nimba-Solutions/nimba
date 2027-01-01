import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, it } from 'vitest'

it('separates observers, planners and workers and restores pending decisions across daemon restarts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-sessions-'))
  const cwd = join(home, 'project')
  await mkdir(cwd)
  const program = resolve('dist/cli/index.js')
  const env = { ...getDefaultEnvironment(), HOME: home, USERPROFILE: home }
  const file = (name: string) => join(home, name + '.token')
  const cli = (name?: string) => async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [program, ...args],
      { cwd, windowsHide: true, env: { ...env, ...name && { NIMBA_SESSION_FILE: file(name) } } })
    return JSON.parse(stdout)
  }
  const owner = cli()
  const worker = cli('worker')
  const observer = cli('reader')
  const mcp = new Client({ name: 'delegated', version: '1' })
  const yaml = 'tasks: { hello: { class_path: nimba.LogLine, options: { line: private-payload } } }\nflows: { demo: { steps: { 1: { task: hello } } } }'
  try {
    await writeFile(join(cwd, 'nimba.yml'), yaml)
    const { id } = await owner('session', 'issue', 'execute', '--file', file('worker'), '--max-runs', '2')
    await worker('session', 'issue', 'plan', '--file', file('planner'), '--minutes', '10')
    await cli('planner')('session', 'issue', 'read', '--file', file('reader'), '--minutes', '5')
    await expect(observer('session', 'plan', 'demo')).rejects.toThrow(/Forbidden/)
    await expect(observer('daemon', 'stop')).rejects.toThrow(/Forbidden/)
    await expect(worker('session', 'audit')).rejects.toThrow(/Forbidden/)
    await expect(worker('settings', 'set', 'scripts', 'allow')).rejects.toThrow()
    await mcp.connect(new StdioClientTransport({ cwd, command: process.execPath, args: [program, 'mcp'],
      stderr: 'ignore', env: { ...env, NIMBA_SESSION_FILE: file('planner') } }))
    expect((await mcp.listTools()).tools.map(tool => tool.name).sort()).toEqual(['list_runs', 'plan_flow', 'run_status', 'watch_run'])
    const plan = await mcp.callTool({ name: 'plan_flow', arguments: { flow: 'demo' } })
    expect(JSON.stringify(plan.content)).toContain('hello')
    expect(JSON.stringify(plan.content)).not.toContain('private-payload')
    const start = () => worker('daemon', 'start', 'flow', 'demo')
    await expect(start()).rejects.toThrow(/approval pending/)
    const [request] = await owner('session', 'pending')
    expect(request.actor).toBe(id)
    expect((await owner('session', 'preview', 'flow', 'demo')).fingerprint).toBe(request.fingerprint)
    await owner('daemon', 'stop')
    await expect(start()).rejects.toThrow(/owner/)
    expect(await owner('session', 'pending')).toEqual([request])
    await owner('session', 'decide', request.id, 'once')
    const other = await owner('session', 'issue', 'execute', '--file', file('other'))
    const lease = await owner('session', 'reserve', other.id)
    await expect(start()).rejects.toThrow(/reserved/)
    expect(await worker('session', 'budget')).toEqual({ remainingRuns: 2 })
    const transferred = await owner('session', 'transfer', lease.id, id)
    expect(transferred.id).not.toBe(lease.id)
    const run = await start()
    expect(run.actor).toBe(id)
    await expect.poll(async () => (await observer('daemon', 'status', run.id)).state,
      { timeout: 45_000, interval: 500 }).toBe('succeeded')
    const history = await observer('daemon', 'watch', run.id)
    expect(history.events).toEqual(expect.arrayContaining(['worker_started', 'step_started', 'step_finished']
      .map(type => expect.objectContaining({ type }))))
    expect(JSON.stringify(history)).not.toContain('private-payload')
    expect(await worker('session', 'budget')).toEqual({ remainingRuns: 1 })
    await expect(worker('daemon', 'review', run.id)).rejects.toThrow(/Forbidden/)
    await expect(worker('daemon', 'reconcile', run.id, 'verified-closed')).rejects.toThrow(/Forbidden/)
    await expect(start()).rejects.toThrow(/approval pending/)
    const [next] = await owner('session', 'pending')
    await owner('session', 'decide', next.id, 'persistent')
    await writeFile(join(cwd, 'nimba.yml'), yaml.replace('LogLine, options: { line: private-payload', 'Sleep, options: { seconds: 90'))
    await expect(start()).rejects.toThrow(/approval pending/)
    const changed = await owner('session', 'pending')
    const pending = changed.find((entry: { id: string }) => entry.id !== next.id)
    await owner('session', 'decide', pending.id, 'once')
    const sleeping = await start()
    await expect.poll(async () => (await observer('daemon', 'watch', sleeping.id)).events,
      { timeout: 45_000, interval: 500 }).toContainEqual(expect.objectContaining({ type: 'step_started' }))
    await expect(owner('session', 'transfer', transferred.id, other.id)).rejects.toThrow(/using/)
    expect(await worker('session', 'budget')).toEqual({ remainingRuns: 0 })
    await owner('session', 'revoke', id)
    await expect.poll(async () => (await owner('daemon', 'status', sleeping.id)).state,
      { timeout: 20_000, interval: 500 }).toBe('cancelled')
    await expect(observer('daemon', 'list')).rejects.toThrow(/Forbidden/)
    expect(await owner('session', 'leases')).toEqual({ reservations: [], runs: [] })
    expect(await owner('session', 'pending')).toEqual([])
    const audit = JSON.stringify(await owner('session', 'audit'))
    expect(audit).toContain('revoke')
    expect(audit).not.toContain(await readFile(file('worker'), 'utf8'))
    expect(audit).not.toContain('private-payload')
  } finally {
    await mcp.close()
    await owner('daemon', 'stop').catch(() => {})
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}, 300_000)
