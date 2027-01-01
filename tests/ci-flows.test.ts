import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkCiTarget, packageApproval, verifyCiResult } from '../src/daemon/package-hub.js'
import { prepareFlowOutputs } from '../src/cli/flow-outputs.js'
import { flowOptions } from '../src/cli/options.js'
import { Project } from '../src/project.js'
import { Org } from '../src/salesforce/org.js'
import { localOrg, records, type Received } from './server.js'

const hub = '00D000000000001'
const version = '04t000000000002AAA'
const packageId = '0Ho000000000003AAA'
const build = 'ci_build_unlocked_feature'
const promote = 'ci_promote_unlocked'
const selected = { promote_package_version: { version_id: version, expected_package_id: packageId } }
let folder: string
let project: Project
let requests: Received[]
const closers: (() => Promise<unknown>)[] = []

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'nimba-ci-'))
  await mkdir(join(folder, 'src'))
  await writeFile(join(folder, 'src/package.xml'), '<Package><types><members>*</members><name>ApexClass</name></types><version>64.0</version></Package>')
  await writeFile(join(folder, 'src/Demo.cls'), 'public class Demo {}')
  await writeFile(join(folder, 'nimba.yml'), 'project: { package: { name: Demo, directory: src } }')
  project = await Project.load(folder)
  vi.spyOn(Org, 'connect').mockImplementation(async (_, guards) => {
    const server = await localOrg(({ soql, path }) => {
      if (soql?.includes('FROM Package2VersionCreateRequest')) return records({ Status: 'Success', Package2VersionId: '05i000000000001' })
      if (soql?.includes('FROM Package2Version')) return records({ Id: '05i000000000001', Package2Id: packageId, SubscriberPackageVersionId: version,
        MajorVersion: 1, MinorVersion: 2, PatchVersion: 0, BuildNumber: 3, IsReleased: false })
      if (soql?.includes('FROM SubscriberPackageVersion')) return records({ Dependencies: null })
      if (soql?.includes('FROM PackageInstallRequest')) return records({ Status: 'SUCCESS' })
      return soql ? records() : { id: path.endsWith('Package2') ? packageId : '08c000000000001', success: true, errors: [] }
    }, { kind: 'production', guards: [...guards ?? []] })
    closers.push(server.close)
    requests = server.received
    return server.org
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0)) await close()
  await rm(folder, { recursive: true, force: true })
})

it('validates source without GitHub mutations and tests a package without looking up a commit status', async () => {
  const runner = await project.runner()
  for (const name of ['ci_validate_source', 'ci_test_package']) {
    const tasks = (await runner.preflight(name)).steps.map(step => step.name)
    expect(tasks).toContain('run_tests')
    expect(tasks.join(' ')).not.toMatch(/github|promote|create_package/)
  }
})

it('refuses a non-scratch target and an implicit latest version before opening the org', async () => {
  expect(() => checkCiTarget(project, 'ci_validate_source', 'hub')).toThrow(/scratch org/)
  expect(() => checkCiTarget(project, promote, 'hub')).toThrow(/exact package/)
  await mkdir(join(folder, 'orgs'))
  await writeFile(join(folder, 'orgs/release.json'), '{}')
  const local = await Project.load(folder)
  expect(() => checkCiTarget(local, 'ci_test_package', 'release', { install_managed: { version: 'latest' } })).toThrow(/exact package/)
  checkCiTarget(local, 'ci_test_package', 'release', { install_managed: { version } })
  local.config.tasks.install_managed!.class_path = 'nimba.Shell'
  expect(() => checkCiTarget(local, 'ci_test_package', 'release', { install_managed: { version } })).toThrow(/built-in/)
  expect(Org.connect).not.toHaveBeenCalled()
})

it('cannot certify an empty or skipped test run', () => {
  const step = (name: string, data: Record<string, unknown>) => ({
    type: 'task' as const, stepNumber: 1, name, duration: 1, skipped: false, result: { success: true, data },
  })
  const tests = step('run_tests', { passed: 3 })
  const installed = step('install_managed', { installed: true })
  const deps = step('update_dependencies', {})
  expect(() => verifyCiResult('ci_test_package', [step('run_tests', { passed: 0 })])).toThrow(/Apex/)
  expect(() => verifyCiResult('ci_test_package', [tests, deps, { ...installed, skipped: true }])).toThrow(/installation/)
  verifyCiResult('ci_test_package', [installed, tests, deps])
})

it('hands off a validated version and dependencies without promoting the feature package', async () => {
  const outputs = await prepareFlowOutputs(project, build, ['version-id=1.subscriber_package_version_id', 'dependencies=1.dependencies', 'package-id=1.package_id'])
  const result = await project.runFlow(build, {}, packageApproval(project, build, 'hub', hub)({ org: 'hub' }))
  expect(result.error).toBeUndefined()
  expect(outputs(result.steps)).toEqual({ 'version-id': version, dependencies: [], 'package-id': packageId })
  expect(requests.filter(r => !r.soql).map(r => r.body)).toMatchObject([
    { Name: 'Demo Unlocked Feature Test', ContainerOptions: 'Unlocked', IsOrgDependent: true },
    { Package2Id: packageId, SkipValidation: false },
  ])
})

it('uses the project build org for a beta without overriding the approved task', async () => {
  await writeFile(join(folder, 'nimba.yml'), 'project: { package: { name: Demo, directory: src, org_definition: dev.json } }')
  await writeFile(join(folder, 'dev.json'), JSON.stringify({ edition: 'Developer', features: ['Communities'] }))
  const local = await Project.load(folder)
  const beta = 'ci_build_unlocked'
  const result = await local.runFlow(beta, {}, packageApproval(local, beta, 'hub', hub)({ org: 'hub' }))
  expect(result.error).toBeUndefined()
  const request = requests.find(r => r.body?.VersionInfo)
  const info = await JSZip.loadAsync(request!.body.VersionInfo, { base64: true })
  expect(JSON.parse(await info.file('package2-descriptor.json')!.async('text')))
    .toMatchObject({ edition: 'Developer', features: ['Communities'] })
})

it('installs the dependency and then the exact build from the action options', async () => {
  const dependency = '04t000000000001AAA'
  const options = await flowOptions(await project.runner(), 'ci_test_package', {
    update_dependencies: { dependencies: JSON.stringify([{ version_id: dependency }]) },
    install_managed: { version },
  })
  project.config.flows.config_apextest = { steps: {} }
  const result = await project.runFlow('ci_test_package', options, { org: 'local', confirm: async () => true })
  expect(result.error).toBeUndefined()
  expect(requests.flatMap(({ body }) => body?.SubscriberPackageVersionKey ?? [])).toEqual([dependency, version])
})

it('limits promotion to an explicit version on the approved hub', async () => {
  const run = packageApproval(project, promote, 'hub', hub, selected)({ org: 'hub' })
  const result = await project.runFlow(promote, selected, run)
  expect(result.error).toBeUndefined()
  expect(requests.find(r => r.soql)?.soql).toContain(version)
  expect(requests.filter(r => !r.soql)).toMatchObject([{ method: 'PATCH', body: { IsReleased: true } }])
})

it('refuses a version whose package does not match the approval', async () => {
  const wrong = { promote_package_version: { version_id: version, expected_package_id: '0Ho000000000004AAA' } }
  const result = await project.runFlow(promote, wrong, packageApproval(project, promote, 'hub', hub, wrong)({ org: 'hub' }))
  expect(result.error?.message).toContain('belongs to package')
  expect(requests.filter(r => !r.soql)).toHaveLength(0)
})

it('rejects a different hub, a project denial and any wider grant', async () => {
  expect(() => packageApproval(project, promote, 'hub', hub)).toThrow()
  expect(() => packageApproval(project, build, 'hub', hub, selected)).toThrow()
  expect(() => packageApproval(project, 'ci_feature', 'hub', hub)).toThrow()
  for (const id of ['00D000000000002', hub]) {
    if (id === hub) project.config.writes.production = 'deny'
    const result = await project.runFlow(promote, selected, packageApproval(project, promote, 'hub', id, selected)({ org: 'hub' }))
    expect(result.success).toBe(false)
    expect(requests.filter(r => !r.soql)).toHaveLength(0)
  }
  project.config.tasks.create_package_version!.class_path = 'nimba.Shell'
  expect(() => packageApproval(project, build, 'hub', hub)).toThrow()
})
