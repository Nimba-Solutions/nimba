import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { taskCommands } from '../src/cli/task.js'
import { flowCommands } from '../src/cli/flow.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NimbaError, Org, Project, taskRecovery, type RecoveryEvent } from '../src/index.js'
import { identifierFix } from '../src/recovery/identifier-fix.js'
import * as host from '../src/recovery/host.js'
import * as verifier from '../src/recovery/verify.js'
import { Deploy } from '../src/tasks/deploy.js'
import { RunTerminal } from '../src/cli/run-terminal.js'

// These unit tests replace Salesforce transports in-process. The CLI integration tests use the real daemon.
vi.mock('../src/daemon/sdk.js', async () => ({ ...await import('../src/project.js'), ...await import('../src/releases.js') }))

let root: string
const path = 'force-app/main/default/classes/Counter.cls'
const diagnosis = { summary: 'Unknown field', evidence: ['E1'], next: 'propose' }
const error = new NimbaError('DEPLOY_FAILED', 'sensitive output', {
  diagnostic: [{ code: 'DEPLOY_FAILED', missingSymbol: 'oops', location: { path: 'classes/Counter.cls', line: 2 } }],
})
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nimba-recovery-'))
  for (const key of ['CI', 'GITHUB_ACTIONS', 'NIMBA_AI_MODE', 'NIMBA_FIX_TRUSTED']) vi.stubEnv(key, undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function fixture(yaml = '', kind = 'scratch') {
  writeFileSync(join(root, 'nimba.yml'), 'project: { package: { directory: force-app } }\n' + yaml)
  const project = await Project.load(root)
  vi.spyOn(project.orgs, 'username').mockResolvedValue('test')
  vi.spyOn(Org, 'connect').mockResolvedValue({ identity: { kind } } as Org)
  const events: RecoveryEvent[] = []
  const run = (fix?: boolean) => ({ org: 'test', recovery: taskRecovery(project, { enabled: fix }, event => events.push(event)) })
  const replies: unknown[] = [diagnosis]
  const complete = vi.fn(async (_request: unknown) => ({ text: JSON.stringify(replies.shift()) }))
  vi.spyOn(host, 'recoveryProvider').mockReturnValue({ complete, requests: 0 })
  const deploy = vi.spyOn(Deploy.prototype, 'execute').mockResolvedValue({ success: false, error })
  return { project, events, run, deploy, replies, complete }
}

it('keeps recovery off by default and honors run and CI restrictions', async () => {
  const { project, events, run, complete } = await fixture()
  expect((await project.runTask('deploy', {}, run())).success).toBe(false)
  expect(run(false).recovery).toBeUndefined()
  vi.stubEnv('GITHUB_ACTIONS', 'true')
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request')
  expect(run(true).recovery).toBeUndefined()
  expect(events).toEqual([])
  expect(complete).not.toHaveBeenCalled()
})

it('diagnoses a standalone exception without disclosing raw output or repeating the task', async () => {
  const { project, run, events, deploy, complete } = await fixture('tasks: { deploy: { fix: true } }')
  deploy.mockRejectedValue(new Error('sensitive output'))
  expect((await project.runTask('deploy', {}, run())).success).toBe(false)
  expect(deploy).toHaveBeenCalledTimes(1)
  expect(events.map(e => e.phase)).toEqual(['diagnosing', 'diagnosed', 'stopped'])
  expect(JSON.stringify(complete.mock.calls)).toContain('TASK_FAILED')
  expect(JSON.stringify([complete.mock.calls, events])).not.toContain('sensitive output')
  const lines: string[] = []
  const terminal = new RunTerminal('verbose', line => lines.push(line))
  events.forEach(e => terminal.render(e, new Date()))
  expect(lines.join(' ')).toContain('Unknown field')
})

it.each([
  { flags: ['--fix'], enabled: false, mode: 'repair' },
  { flags: ['--no-fix'], enabled: true, mode: undefined },
  { flags: ['--analyze'], enabled: false, mode: 'analyze' },
  { flags: [], enabled: true, mode: 'repair' },
])('resolves $flags over fix=$enabled and emits JSON', async ({ flags, enabled, mode }) => {
  const { project, complete } = await fixture('fix: ' + enabled)
  vi.spyOn(Project, 'load').mockResolvedValue(project)
  const cli = new Command()
  taskCommands(cli)
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  await expect(cli.parseAsync(['task', 'run', 'deploy', '--json', ...flags], { from: 'user' })).rejects.toBe(error)
  const rows = stdout.mock.calls.map(([chunk]) => JSON.parse(String(chunk)))
  expect(rows.at(-1)).toMatchObject({ event: 'run.end', success: false })
  expect(rows.filter(r => r.event === 'recovery').map(r => r.phase)).toEqual(
    mode ? ['diagnosing', 'diagnosed', 'stopped'] : [])
  expect(complete).toHaveBeenCalledTimes(mode ? 1 : 0)
  if (mode) expect(host.recoveryProvider).toHaveBeenCalledWith(expect.objectContaining({ mode }), expect.anything())
})

it('overrides nested settings with the flow CLI and rejects conflicting switches', async () => {
  const { project } = await fixture(`fix: false
flows:
  check:
    fix: false
    steps: { 1: { task: deploy } }
tasks: { deploy: { fix: false } }`)
  vi.spyOn(Project, 'load').mockResolvedValue(project)
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const run = (...flags: string[]) => {
    const cli = new Command()
    cli.exitOverride().configureOutput({ writeErr: () => {} })
    flowCommands(cli)
    return cli.parseAsync(['flow', 'run', 'check', '--json', ...flags], { from: 'user' })
  }
  await expect(run('--no-fix', '--analyze')).rejects.toMatchObject({ code: 'commander.conflictingOption' })
  expect(host.recoveryProvider).not.toHaveBeenCalled()
  await expect(run('--analyze')).rejects.toThrow()
  expect(host.recoveryProvider).toHaveBeenCalledWith(expect.objectContaining({ mode: 'analyze' }), expect.anything())
})

it('allows YAML defaults only on a trusted dispatch in Actions', async () => {
  const { run } = await fixture('fix: true')
  vi.stubEnv('CI', 'true')
  vi.stubEnv('GITHUB_ACTIONS', 'true')
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request')
  expect(run().recovery).toBeUndefined()
  vi.stubEnv('NIMBA_FIX_TRUSTED', 'true')
  expect(run().recovery).toBeDefined()
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request_target')
  expect(run(true).recovery).toBeUndefined()
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request')
  vi.stubEnv('NIMBA_AI_MODE', 'off')
  expect(run(true).recovery).toBeUndefined()
})

it.each(['sandbox', 'production'])('only diagnoses in %s and preserves the failure if the model fails', async kind => {
  const { project, run, events, deploy, complete } = await fixture('', kind)
  complete.mockRejectedValue(new Error('secret'))
  const result = await project.runTask('deploy', {}, run(true))
  expect(result.error).toBe(error)
  expect(deploy).toHaveBeenCalledTimes(1)
  expect(events.map(e => e.phase)).toEqual(['diagnosing', 'stopped'])
  expect(JSON.stringify(events)).not.toContain('secret')
})

it('rejects unrelated edits, unknown identifiers and edits on other lines before a CI retry', () => {
  const text = 'class Counter { Integer count;\n Integer i = oops;\n}'
  const source = [{ path, text, firstLine: 1, lastLine: 3, originalBlob: 'a'.repeat(40) }]
  for (const content of [text.replace('oops', 'other'), text.replace('oops', 'count') + ' ', text.replace('count', 'i')]) {
    expect(() => identifierFix(source, new Map([[path, content]]), [
      { code: 'DEPLOY_FAILED', id: 'E1', phase: 'execution', step: '1', location: { path, line: 2 }, missingSymbol: 'oops' },
    ])).toThrow()
  }
})

it.each([
  { passed: true, ci: false },
  { passed: false, ci: false },
  { passed: true, ci: true },
  { passed: false, ci: true },
])('retries a verified deployment locally and continues to the next step in CI ($passed, $ci)', async ({ passed, ci }) => {
  if (ci) {
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request')
    vi.stubEnv('NIMBA_FIX_TRUSTED', 'true')
  }
  const { project, run, events, deploy, replies } = await fixture(`
flows:
  outer:
    fix: true
    fix_options: { max_attempts: 1 }
    steps:
      1: { task: deploy }
      2: { flow: inner }
      3: { task: deploy }
  inner:
    steps:
      1: { task: deploy }
`)
  mkdirSync(join(root, 'force-app/main/default/classes'), { recursive: true })
  writeFileSync(join(root, path), 'public class Counter { Integer count = 1;\n  Integer i = oops;\n}\n')
  writeFileSync(join(root, path + '-meta.xml'), '<meta/>')
  git('init', '-q', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  replies.push({ head: ci && !passed ? 'b'.repeat(40) : git('rev-parse', 'HEAD'), edits: [{ path, originalBlob: git('rev-parse', 'HEAD:' + path),
    firstLine: 2, lastLine: 2, replacement: '  Integer i = count;' }] })
  deploy.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error }).mockResolvedValue({ success: true })
  const verify = vi.spyOn(verifier, 'verifyApex').mockResolvedValueOnce({ kind: 'failed', failures: ['E1'] })
    .mockResolvedValue(passed ? { kind: 'passed', checks: ['deploy', 'run_tests'] } : { kind: 'blocked' })
  const result = await project.runFlow('outer', {}, run())
  expect(verify, JSON.stringify(events)).toHaveBeenCalledTimes(ci ? 0 : 2)
  if (!ci) expect(verify.mock.calls[1]![0].get(path)).toContain('i = count')
  expect(result.success, JSON.stringify(events)).toBe(passed)
  expect(events.every(event => event.path === '2/1')).toBe(true)
  if (ci && !passed) {
    expect(events.at(-1)).toMatchObject({ phase: 'stopped', summary:
      'The proposed edit did not match the checked-out Apex source or the reported identifier.' })
  } else if (ci) {
    const hash = createHash('sha256').update(readFileSync(join(root, path), 'utf8')).digest('hex')
    expect(events.at(-2)).toMatchObject({ phase: 'applied', files: [path], blobs: { [path]: hash } })
  } else expect(events.at(-1)?.phase).toBe(passed ? 'retrying' : 'stopped')
  expect(deploy).toHaveBeenCalledTimes(passed ? 4 : 2)
  expect(readFileSync(join(root, path), 'utf8')).toContain(passed ? 'i = count' : 'oops')
}, 30000)
