import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowStepResult } from '@db-lyon/flowkit'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flowCommands } from '../src/cli/flow.js'
import { prepareFlowOutputs } from '../src/cli/flow-outputs.js'
import { Project } from '../src/project.js'

// Keep the simulated Salesforce transport in the process that owns the spies.
vi.mock('../src/daemon/sdk.js', () => import('../src/project.js'))
import { Org } from '../src/salesforce/org.js'
import { localOrg, records } from './server.js'

const id = '04t000000000002AAA'
const dependency = '04t000000000003AAA'
const packageId = '0Ho000000000001AAA'
let directory: string
let project: Project
let stdout: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-output-'))
  await writeFile(join(directory, 'nimba.yml'), `
tasks:
  lookup:
    class_path: nimba.PackageDataFromCommitStatus
    options: { version_id: ${id}, context: test }
flows:
  demo:
    steps:
      1: { flow: inner }
      2: { task: lookup, when: "not org_config.scratch" }
  inner:
    steps:
      90: { task: lookup }
`)
  project = await Project.load(directory)
  vi.spyOn(Project, 'load').mockResolvedValue(project)
  stdout = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += chunk; return true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

function run(...args: string[]) {
  const program = new Command()
  flowCommands(program)
  return program.parseAsync(['flow', 'run', 'demo', '--org', 'local', ...args], { from: 'user' })
}

it('omits the package ID and raw reason from a generic task diagnostic', async () => {
  const server = await localOrg(() => records())
  vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
  try {
    await expect(run('--json')).rejects.toThrow(/cannot read the dependencies/)
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))
    const failures = events.filter(row => row.diagnostic)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ event: 'step.end', path: '1/90', reason: expect.stringContaining(id) })
    expect(failures[0].diagnostic).toEqual([{ code: 'TASK_FAILED' }])
  } finally {
    await server.close()
  }
})

it('selects explicit nested outputs in the last event only and fails atomically on skipped steps', async () => {
  const server = await localOrg(() => records({ Dependencies: { ids: [{ subscriberPackageVersionId: dependency }] } }))
  vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
  try {
    await run('--json', '--output', 'version-id=1/90.version_id', '--output', 'deps=1/90.dependencies')
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(events.filter(event => event.outputs)).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ event: 'run.end', success: true, outputs: { 'version-id': id, deps: [{ version_id: dependency }] } })
    stdout = ''
    await expect(run('--json', '--output', 'version-id=1/90.version_id', '--output', 'missing=2.version_id'))
      .rejects.toMatchObject({ code: 'FLOW_OUTPUT_UNAVAILABLE' })
    const last = JSON.parse(stdout.trim().split('\n').at(-1)!)
    expect(last).toMatchObject({ event: 'run.end', success: false, counts: { done: 1, skipped: 1 } })
    expect(last).not.toHaveProperty('outputs')
    stdout = ''
    await run('--json')
    expect(stdout).not.toContain('"outputs"')
  } finally {
    await server.close()
  }
})

it('refuses invalid selectors and task overrides before starting any work', async () => {
  const execute = vi.spyOn(project, 'runFlow')
  const invalid = { code: 'INVALID_FLOW_OUTPUT' }
  await expect(run('--output', 'x=1/90.version_id')).rejects.toMatchObject(invalid)
  for (const selector of ['invalid', 'x=9.version_id', 'x=1.version_id', 'x=2/1.version_id', 'x=1/90.install_key', 'constructor=2.version_id']) {
    await expect(run('--json', '--output', selector)).rejects.toMatchObject(invalid)
  }
  await expect(run('--json', '--output', 'x=1/90.version_id', '--output', 'X=2.version_id')).rejects.toMatchObject(invalid)
  project.config.tasks.lookup!.class_path = 'tasks/custom'
  await expect(run('--json', '--output', 'x=1/90.version_id')).rejects.toMatchObject(invalid)
  expect(execute).not.toHaveBeenCalled()
  expect(stdout).toBe('')
})

it('exports validated 2GP identifiers and dependency IDs without installation keys or intermediate attempts', async () => {
  const select = await prepareFlowOutputs(project, 'build_unlocked_test_package', [
    'id=1.subscriber_package_version_id', 'pkg=1.package_id', 'version=1.version_number', 'deps=1.dependencies', 'released=2.version_id',
  ])
  const data = { subscriber_package_version_id: id, package_id: packageId, version_number: '1.2.0.7',
    dependencies: [{ version_id: dependency, password: 'secret' }], install_key: 'secret' }
  const create: FlowStepResult = { stepNumber: 1, type: 'task', name: 'create_package_version', skipped: false, duration: 10,
    result: { success: true, data } }
  const promote: FlowStepResult = { stepNumber: 2, type: 'task', name: 'promote_package_version', skipped: false, duration: 1,
    result: { success: true, data: { version_id: id } } }
  expect(select([create, promote])).toEqual({ id, pkg: packageId, version: '1.2.0.7', deps: [{ version_id: dependency }], released: id })
  const missing = { code: 'FLOW_OUTPUT_UNAVAILABLE' }
  expect(() => select([create])).toThrow(expect.objectContaining(missing))
  expect(() => select([create, { ...promote, ignoredFailure: true }])).toThrow(expect.objectContaining(missing))
  expect(() => select([create, { ...promote, result: { success: false }, previousAttempts: [promote] }])).toThrow(expect.objectContaining(missing))
  for (const invalid of [{ subscriber_package_version_id: packageId }, { package_id: id }, { version_number: 'secret' },
    { dependencies: [{ version_id: 'secret' }] }]) {
    expect(() => select([{ ...create, result: { success: true, data: { ...data, ...invalid } } }, promote])).toThrow(expect.objectContaining(missing))
  }
})
