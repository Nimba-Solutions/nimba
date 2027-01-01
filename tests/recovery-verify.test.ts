import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FlowRunResult, FlowStepResult } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NimbaError, type Diagnostic } from '../src/errors.js'
import { Project } from '../src/project.js'
import type { Failure } from '../src/recovery/evidence.js'
import { verifyApex } from '../src/recovery/verify.js'

const base = 'force-app/main/default/classes/'
const path = base + 'ExampleValue.cls'
const test = base + 'ExampleValueTest.cls'
const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n' +
  '  <apiVersion>63.0</apiVersion>\n  <status>Active</status>\n</ApexClass>\n'
const files = new Map([
  [path, 'public class ExampleValue { public static Integer readValue() { return 42; } }'],
  [path + '-meta.xml', xml],
  [test, '@isTest private class ExampleValueTest { @isTest static void readsValue() { System.assertEquals(42, ExampleValue.readValue()); } }'],
  [test + '-meta.xml', xml],
])
const issue: Diagnostic = { code: 'DEPLOY_FAILED', component: 'ExampleValue', missingSymbol: 'numbre',
  location: { path: 'classes/ExampleValue.cls', line: 4 } }
const report: Failure = {
  version: 1, flow: 'ci_validate_source', outcome: 'failed', cleanup: 'passed',
  run: { repository: 'example/project', id: '1', attempt: 1, job: 'source' },
  revision: { base: 'a'.repeat(40), head: 'b'.repeat(40), tested: 'c'.repeat(40) },
  evidence: [{ ...issue, phase: 'execution', id: 'E1', task: 'deploy', step: '2/2', location: { path, line: 4 } }],
}
const created = { state: 'created' as const, orgId: '00D000000000001', hub: 'hub', requestId: 'request',
  username: 'scratch@example.invalid', expires: '2030-01-01' }
const load = Project.load.bind(Project)
let project: Project
let name: string
let controller: AbortController
let flow: FlowRunResult
let deploy: FlowStepResult
let tests: FlowStepResult
let active: boolean

function check() {
  return verifyApex(files, report, controller.signal)
}

beforeEach(() => {
  controller = new AbortController()
  active = false
  const step = { stepNumber: 2, skipped: false, duration: 1, attempts: 1 }
  deploy = { ...step, type: 'task', name: 'deploy', result: { success: true, data: { deploy_id: '0Af000000000001', components: 2 } } }
  tests = { ...step, stepNumber: 4, type: 'task', name: 'run_tests', result: { success: true, data: { passed: 1, skipped: 0 } } }
  flow = { success: true, duration: 2, steps: [{ ...step, type: 'flow', name: 'deploy_unmanaged', nestedSteps: [deploy] }, tests] }
  vi.spyOn(Project, 'load').mockImplementation(async dir => {
    project = await load(dir)
    name = Object.keys(project.config.orgs.scratch)[0]!
    vi.spyOn(project.orgs, 'list').mockImplementation(() => [
      { name, isGlobal: false, isDefault: false, state: active ? 'created' : 'not created' },
    ])
    vi.spyOn(project.orgs, 'create').mockImplementation(async () => {
      active = true
      return created
    })
    vi.spyOn(project.orgs, 'delete').mockResolvedValue()
    vi.spyOn(project, 'runFlow').mockImplementation(async (_, __, options) => {
      options?.progress?.connected?.(name, { ...created, kind: 'scratch' })
      return flow
    })
    return project
  })
})
afterEach(() => { vi.restoreAllMocks() })

it('uses a fresh, one-day project and requires the complete deployment and real test results', async () => {
  expect(await check()).toEqual({ kind: 'passed', checks: ['deploy', 'run_tests'] })
  const prior = name
  expect(project.config.orgs.scratch[name]?.days).toBe(1)
  expect(project.config.writes).toMatchObject({ sandbox: 'deny', production: 'deny' })
  expect(project.orgs.create).toHaveBeenCalledWith(name, { signal: controller.signal })
  expect(project.runFlow).toHaveBeenCalledWith('ci_validate_source', { run_tests: { required_org_code_coverage_percent: 75 } },
    expect.objectContaining({ org: created.username, signal: controller.signal }))
  expect(project.orgs.delete).toHaveBeenCalledWith(name, { signal: expect.any(AbortSignal) })
  expect(existsSync(project.directory)).toBe(false)
  active = false
  expect((await check()).kind).toBe('passed')
  expect(name).not.toBe(prior)
})

it('refuses unapproved metadata and paths before setup', async () => {
  const invalid = [
    ['nimba.yml', 'tasks: {}'], [base + '../out.cls', 'x'], [path + '-meta.xml', '<!DOCTYPE xml>' + xml],
    [path + '-meta.xml', xml.replace('Active', 'Deleted')], [test, 'class NoTests {}'], [path, '%%%NAMESPACE%%%'],
    [path, 'A'.repeat(2 * 1024 * 1024)],
  ] as const
  for (const [key, value] of invalid) {
    expect(await verifyApex(new Map(files).set(key, value), report, controller.signal)).toEqual({ kind: 'blocked' })
  }
  controller.abort()
  expect(await check()).toEqual({ kind: 'blocked' })
  expect(Project.load).not.toHaveBeenCalled()
})

it.each(['skip', 'zero tests', 'missing deployment', 'partial deployment', 'ignored failure'])('blocks %s', async reason => {
  if (reason === 'skip') tests.result!.data!.skipped = 1
  if (reason === 'zero tests') tests.result!.data!.passed = 0
  if (reason === 'missing deployment') deploy.skipped = true
  if (reason === 'partial deployment') deploy.result!.data!.components = 1
  if (reason === 'ignored failure') tests.ignoredFailure = true
  expect(await check()).toEqual({ kind: 'blocked' })
})

it('matches the original deployment diagnostics and blocks a new failure', async () => {
  flow.success = false
  tests.skipped = true
  const diagnostic: Diagnostic[] = [issue]
  deploy.result = { success: false, error: new NimbaError('DEPLOY_FAILED', 'private details', { diagnostic }) }
  expect(await check()).toEqual({ kind: 'failed', failures: ['E1'] })
  active = false
  diagnostic.push({ ...issue, missingSymbol: 'different' })
  expect(await check()).toEqual({ kind: 'blocked' })
})

it('rejects a different Apex assertion and keeps matching names out of the result', async () => {
  const fact = { id: 'E1', phase: 'execution' as const, code: 'TESTS_FAILED' as const, test: 'ExampleValueTest.readsValue', step: '4' }
  flow.success = false
  tests.result = { success: false, error: new NimbaError('TESTS_FAILED', 'private details',
    { diagnostic: [{ code: fact.code, test: fact.test }] }) }
  expect(await verifyApex(files, { ...report, evidence: [fact] }, controller.signal)).toEqual({ kind: 'failed', failures: ['E1'] })
  active = false
  expect(await check()).toEqual({ kind: 'blocked' })
})

it.each(['cancel', 'create failed', 'cleanup failed', 'unowned', 'wrong org'])('handles %s independently of the result', async reason => {
  const setup = vi.mocked(Project.load).getMockImplementation()!
  vi.mocked(Project.load).mockImplementation(async dir => {
    const loaded = await setup(dir)
    expect(await readFile(join(dir!, path), 'utf8')).toBe(files.get(path))
    if (reason === 'cleanup failed') vi.mocked(loaded.orgs.delete).mockRejectedValue(new Error('cleanup'))
    if (reason === 'cancel') vi.mocked(loaded.runFlow).mockImplementation(async () => { controller.abort(); return flow })
    if (reason === 'create failed') vi.mocked(loaded.orgs.create).mockImplementation(async () => { active = true; throw new Error() })
    if (reason === 'unowned') vi.mocked(loaded.orgs.list).mockReturnValue([{ name, isGlobal: true, isDefault: false, state: 'connected' }])
    if (reason === 'wrong org') vi.mocked(loaded.runFlow).mockImplementation(async (_, __, options) => {
      options?.progress?.connected?.(name, { ...created, orgId: '00D000000000002', kind: 'scratch' })
      return flow
    })
    return loaded
  })
  expect(await check()).toEqual({ kind: 'blocked' })
  if (reason === 'unowned') {
    expect(project.orgs.create).not.toHaveBeenCalled()
    expect(project.orgs.delete).not.toHaveBeenCalled()
  } else {
    const signal = vi.mocked(project.orgs.delete).mock.calls[0]?.[1]?.signal
    expect(signal).not.toBe(controller.signal)
    expect(signal?.aborted).toBe(false)
  }
})
