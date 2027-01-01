import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger, type Logger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as metadataApi from '../src/metadata/metadata-api.js'
import { showRun } from '../src/cli/run-display.js'
import { componentFailure, testFailure } from '../src/salesforce/diagnostics.js'
import { Deploy, DeployBundles } from '../src/tasks/deploy.js'
import { runInOrg, writeFiles } from './metadata.js'
import { records } from './server.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'nimba.yml': 'tasks: {}' })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const classFiles = (folder: string, name: string) => ({
  [`${folder}/package.xml`]: `<Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>${name}</members><name>ApexClass</name></types><version>64.0</version></Package>`,
  [`${folder}/classes/${name}.cls`]: `class ${name} {}`, [`${folder}/classes/${name}.cls-meta.xml`]: '<ApexClass/>',
})
const run = (task: string, options: Record<string, unknown>, reply: Parameters<typeof runInOrg>[1]['reply'] = () => records()) =>
  runInOrg(directory, { reply }, (project, org) => project.runTask(task, options, { org }))

it('keeps only Salesforce names and relative locations in diagnostic fields', () => {
  expect(componentFailure('Account.Status__c', 'objects\\Account.object', 0)).toEqual({
    code: 'DEPLOY_FAILED', component: 'Account.Status__c', location: { path: 'objects/Account.object' },
  })
  for (const path of ['../classes/A.cls', 'C:\\user\\A.cls', '/home/work', 'classes/ghp_example.cls', '00D000000000000/test']) {
    expect(componentFailure('user@example.org', path, 5)).toEqual({ code: 'DEPLOY_FAILED' })
  }
  expect(testFailure('01p000000000000', 'method')).toEqual({ code: 'TESTS_FAILED' })
  expect(testFailure('Example', 'github_pat_example')).toEqual({ code: 'TESTS_FAILED' })
  expect(componentFailure('A', undefined, undefined, 'Variable does not exist: ghp_example')).not.toHaveProperty('missingSymbol')
  expect(componentFailure('A', undefined, undefined, 'Variable does not exist: Field__c\nsecret')).not.toHaveProperty('missingSymbol')
})

it.each([1, 33])('emits one diagnostic for a nested task with %i failures and never truncates evidence', async count => {
  await writeFiles(directory, { ...classFiles('src', 'A'), 'nimba.yml': `
flows:
  outer:
    steps:
      2: { flow: inner }
  inner:
    steps:
      3: { task: deploy, options: { path: src, rest_deploy: true } }
` })
  const id = '0Af000000000001'
  const failure = { fullName: 'A', fileName: 'zip/classes/A.cls', lineNumber: '7', problem: 'Variable does not exist: Field__c' }
  const events: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(line => { events.push(String(line)); return true })
  const { result } = await runInOrg(directory, {
    reply: ({ method }) => method === 'POST' ? { id } : { deployResult: {
      id, done: true, success: false, status: 'Failed', details: { componentFailures: Array(count).fill(failure) },
    } },
  }, (project, org) => showRun({ project, org, name: 'outer', kind: 'flow', json: true, prompt: false },
    options => project.runFlow('outer', {}, options)))
  expect(result.success).toBe(false)
  const rows = events.map(line => JSON.parse(line))
  const failures = rows.filter(row => row.diagnostic)
  expect(failures).toHaveLength(1)
  expect(failures[0]).toMatchObject({ event: 'step.end', name: 'deploy', path: '2/3', status: 'failed' })
  expect(failures[0].diagnostic).toEqual(count === 1
    ? [{ code: 'DEPLOY_FAILED', component: 'A', missingSymbol: 'Field__c', location: { path: 'classes/A.cls', line: 7 } }]
    : [])
  expect(rows.at(-1)).toMatchObject({ event: 'run.end', success: false })
}, 30_000)

it('adds zipped static resources to what it deploys, and takes them into a release', async () => {
  await writeFiles(directory, { ...classFiles('src', 'A'), 'assets/App/js/app.js': 'code', 'assets/App.resource-meta.xml': '<StaticResource/>' })
  const options = { path: 'src', static_resource_path: 'assets' }
  const { result, deployed: [files] } = await run('deploy', options)
  expect(result.error).toBeUndefined()
  expect(Object.keys(files!)).toEqual(expect.arrayContaining(['classes/A.cls', 'staticresources/App.resource', 'staticresources/App.resource-meta.xml']))
  expect(await Deploy.installable.files(options, directory)).toEqual(['src', 'assets'])
  const freeze = (path: string) => DeployBundles.freezable.freeze({ ...options, path }, { projectDir: directory } as never)
  await writeFiles(directory, classFiles('bundles/one', 'B'))
  expect((await freeze('bundles')).map(step => step.files)).toEqual([[join('bundles', 'one'), 'assets']])
  expect(await freeze('none')).toEqual([])
})

it('deploys only the bundles with nothing that the org already has', async () => {
  await writeFiles(directory, { ...classFiles('bundles/one', '___NAMESPACE___A'), ...classFiles('bundles/two', 'B') })
  const { result, deployed } = await runInOrg(directory, { reply: () => records() }, async (project, org) => {
    const retrieve = vi.spyOn(metadataApi, 'retrieveMembers').mockImplementation(async (_, { ApexClass: names }) =>
      ({ folder: '', missing: names!.includes('B') ? ["Entity of type 'ApexClass' named 'B' cannot be found"] : [] }))
    const answer = await project.runTask('deploy_pre', { path: 'bundles', collision_check: true, namespace_inject: 'ns', unmanaged: false }, { org })
    // The names are the ones that the org would get.
    expect(retrieve.mock.calls.map(([, members]) => members)).toEqual([{ ApexClass: ['ns__A'] }, { ApexClass: ['B'] }])
    return answer
  })
  expect(result.data).toEqual({ components: 1, collisions: { ApexClass: ['ns__A'] } })
  expect(deployed.map(files => 'classes/B.cls' in files)).toEqual([true])
})

it('deploys through the REST API, rolls back on a problem, and reports it', async () => {
  await writeFiles(directory, classFiles('src', 'A'))
  const reply = (problem?: string) => ({ method }: { method: string }) => method === 'POST' ? { id: '0Af000000000001' } : {
    deployResult: { id: '0Af000000000001', done: true, success: !problem, status: problem ? 'Failed' : 'Succeeded', numberComponentsDeployed: 1,
      details: { componentFailures: problem ? [{ componentType: 'ApexClass', fullName: 'A', problem }] : [], componentSuccesses: [] } },
  }
  const { result, received } = await run('deploy', { path: 'src', rest_deploy: true, namespace_inject: null }, reply())
  expect(result.data).toEqual({ components: 1, collisions: {}, deploy_id: '0Af000000000001' })
  expect(received.map(({ method, path }) => `${method} ${path.replace(/^.*\/v64\.0/, '')}`)).toEqual(['POST /metadata/deployRequest', 'GET /metadata/deployRequest/0Af000000000001'])
  expect(received[0]!.body).toContain('"rollbackOnError":true')
  expect((await run('deploy', { path: 'src', rest_deploy: true, namespace_inject: null }, reply('No such type'))).result.error)
    .toMatchObject({ code: 'DEPLOY_FAILED', message: 'ApexClass A: No such type' })
})

async function loggedDeployment(statuses: object[], options: Record<string, unknown> = {}) {
  await writeFiles(directory, classFiles('src', 'A'))
  const info: string[] = []
  const debug: string[] = []
  const summaries: unknown[] = []
  const logger: Logger = { ...noopLogger, child: () => logger,
    info: (line, fields) => {
      info.push(String(line))
      if (fields && typeof fields === 'object' && 'summary' in fields && fields.summary) summaries.push(fields)
    }, debug: line => void debug.push(String(line)) }
  const id = '0Af000000000001'
  const { result } = await runInOrg(directory, {
    reply: ({ method }) => method === 'POST' ? { id } : { deployResult: { id, ...statuses.shift() } },
  }, (project, org) => project.runTask('deploy', { path: 'src', rest_deploy: true, ...options }, { org, logger }))
  return { result, info, debug, summaries }
}

it('shows exact deployment counts as they change and summarizes changes even after the last poll', async () => {
  const progress = { done: false, status: 'InProgress', numberComponentsTotal: 45, numberComponentsDeployed: 24 }
  const { result, info, debug, summaries } = await loggedDeployment([
    progress, progress, { ...progress, numberComponentsDeployed: 25 },
    { ...progress, numberComponentsDeployed: 45, numberTestsTotal: 2, numberTestsCompleted: 1, stateDetail: 'Running A.test' },
    { done: true, status: 'Succeeded', success: true, numberComponentsTotal: 45, numberComponentsDeployed: 45,
      numberTestsTotal: 2, numberTestsCompleted: 2, details: { componentSuccesses: [
        { fileName: 'package.xml', changed: true },
        { componentType: 'ApexClass', fullName: 'A', created: 'true', changed: true },
        { componentType: 'ApexClass', fullName: 'B', created: 'false', changed: true },
        { componentType: 'ApexClass', fullName: 'C', deleted: true, changed: true },
        { componentType: 'ApexClass', fullName: 'D', changed: 'false' },
      ] } },
  ], { test_level: 'RunLocalTests' })
  expect(result.error).toBeUndefined()
  expect(info.filter(line => line.startsWith('In progress'))).toEqual([
    'In progress · 24/45 components', 'In progress · 25/45 components', 'In progress · 45/45 components · 1/2 Apex tests · Running A.test',
  ])
  expect(info).toContain('Deployment 0Af000000000001 started (REST, RunLocalTests).')
  expect(info).toContain('Deployment succeeded · 45/45 components · 2/2 Apex tests')
  expect(info).toContain('1 created · 1 updated · 1 deleted')
  expect(summaries).toEqual([{ summary: '45 components' }, { summary: '1 created · 1 updated · 1 deleted', appendSummary: true }])
  expect(debug).toContain('Updated ApexClass B.')
}, 30_000)

it('distinguishes validation from deployment and locates component and test failures', async () => {
  const { result, info, summaries } = await loggedDeployment([{
    done: true, success: false, status: 'Failed', numberComponentsDeployed: 0, numberComponentErrors: 1, numberTestErrors: 2,
    details: { componentFailures: { fileName: 'classes/A.cls', lineNumber: 5, columnNumber: 12, problem: 'No such name' },
      runTestResult: { failures: { name: 'A', methodName: 'check', message: 'Expected true', stackTrace: 'Class.A.check: line 7' } } },
  }], { check_only: true })
  expect(info).toContain('Validation failed · 1 component error · 2 test failures')
  expect(summaries).toEqual([])
  expect(result.error).toMatchObject({ code: 'DEPLOY_FAILED', message: 'classes/A.cls:5:12: No such name\nA.check: Expected true\nClass.A.check: line 7' })
  expect(result.error).toHaveProperty('diagnostic', [
    { code: 'DEPLOY_FAILED', location: { path: 'classes/A.cls', line: 5 } },
    { code: 'TESTS_FAILED', test: 'A.check' },
  ])
})

it('never describes a validated component as a saved change', async () => {
  const { info, debug, summaries } = await loggedDeployment([{
    done: true, success: true, status: 'Succeeded', numberComponentsDeployed: 1,
    details: { componentSuccesses: { componentType: 'ApexClass', fullName: 'A', changed: true } },
  }], { check_only: true })
  expect(info).toContain('Preparing src for validation.')
  expect(info).toContain('Validation succeeded · 1 component')
  expect(summaries).toEqual([{ summary: '1 component' }])
  expect([...info, ...debug].join('\n')).not.toMatch(/updated/i)
})
