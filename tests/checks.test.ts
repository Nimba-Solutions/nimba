import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as metadataApi from '../src/metadata/metadata-api.js'
import { CheckComponents, CheckDatasetLoad, GetInstalledPackages } from '../src/tasks/checks.js'
import { RetrieveTasks } from '../src/tasks/retrieve-tasks.js'
import { Project } from '../src/project.js'
import { runInOrg, writeFiles } from './metadata.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})
async function open(reply: Parameters<typeof localOrg>[0]) {
  const server = await localOrg(reply)
  close = server.close
  return { ...server, context: { projectDir, org: server.org, logger: noopLogger } as never }
}

it('writes the version of each managed package as Salesforce does', async () => {
  const installed = (NamespacePrefix: string | null, MajorVersion: number, MinorVersion: number, PatchVersion: number, BuildNumber: number, IsBeta: boolean) =>
    ({ SubscriberPackage: { NamespacePrefix }, SubscriberPackageVersion: { MajorVersion, MinorVersion, PatchVersion, BuildNumber, IsBeta } })
  const { context } = await open(() => records(installed('a', 1, 2, 0, 4, false), installed('b', 1, 2, 1, 1, false), installed('c', 3, 0, 0, 5, true), installed(null, 1, 0, 0, 1, false)))
  expect((await new GetInstalledPackages(context, {}).run()).data).toEqual({ result: { a: '1.2', b: '1.2.1', c: '3.0 (Beta 5)' } })
})

it.each([[true, true], [false, false]])('answers whether the user can load a dataset, when the field is createable: %s', async (createable, result) => {
  await writeFiles(projectDir, { 'datasets/qa/qa.mapping.yml': 'Accounts: { sf_object: Account, fields: [Name] }' })
  const { context, received } = await open(({ path }) => path.endsWith('/describe')
    ? { fields: [{ name: 'Name', type: 'string', createable, updateable: createable }], recordTypeInfos: [] } : { sobjects: [{ name: 'Account', createable: true }] })
  expect((await new CheckDatasetLoad(context, { dataset: 'qa' }).run()).data).toEqual({ result })
  expect(received.every(({ method }) => method === 'GET')).toBe(true)
})

const layout = {
  'src/package.xml': `<Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>A</members><members>B</members><name>ApexClass</name></types>
    <types><members>Case</members><name>Settings</name></types><version>64.0</version></Package>`,
  'src/classes/A.cls': '', 'src/classes/A.cls-meta.xml': '<ApexClass/>', 'src/classes/B.cls': '', 'src/classes/B.cls-meta.xml': '<ApexClass/>',
}
const check = async (missing: string[]) => {
  await writeFiles(projectDir, layout)
  vi.spyOn(metadataApi, 'retrieveMembers').mockResolvedValue({ missing } as never)
  return new CheckComponents((await open(() => ({}))).context, { paths: 'src' }).run()
}

it('leaves out the components that the org lacks', async () => {
  expect((await check(["Entity of type 'ApexClass' named 'B' cannot be found"])).data).toEqual({ result: { ApexClass: ['A'] } })
  expect((await check(["Entity type: 'ApexClass' is unknown"])).data).toEqual({ result: {} })
})

it('does not guess when Salesforce says something else', async () => {
  expect((await check(['You cannot retrieve this.'])).error).toMatchObject({ code: 'RETRIEVE_FAILED', message: expect.stringContaining('You cannot retrieve this.') })
})

const flows = `
tasks:
  look: { class_path: nimba.CheckComponents, options: { name: install } }
flows:
  inner:
    steps:
      1: { task: deploy }
      2: { task: deploy_pre }
  install:
    steps:
      1: { flow: inner, options: { deploy: { path: src } } }
      2: { task: deploy, options: { path: never }, when: false }
      3: { task: deploy, options: { path: missing } }
      4: { task: log, options: { line: src } }
  looks: { steps: { 1: { task: look } } }
  asks: { steps: { 1: { task: deploy, options: { path: src }, when: not tasks.look() } } }
`
const classes = (name: string) => `<Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>${name}</members><name>ApexClass</name></types><version>64.0</version></Package>`

it('looks for what the deploy steps of a flow deploy, nested flows and bundles included', async () => {
  await writeFiles(projectDir, {
    ...layout, 'nimba.yml': flows, 'never/package.xml': classes('Never'), 'never/classes/Never.cls': '', 'never/classes/Never.cls-meta.xml': '<ApexClass/>',
    'unpackaged/pre/one/package.xml': classes('Pre'), 'unpackaged/pre/one/classes/Pre.cls': '', 'unpackaged/pre/one/classes/Pre.cls-meta.xml': '<ApexClass/>',
  })
  const { result } = await runInOrg(projectDir, {}, async (project, org) => {
    vi.spyOn(metadataApi, 'retrieveMembers').mockResolvedValue({ missing: [] } as never)
    return project.runTask('look', {}, { org })
  })
  expect(result.data).toEqual({ result: { ApexClass: ['A', 'B', 'Pre'] } })
})

it.each(['looks', 'asks'])('refuses to publish a flow that looks up another flow: %s', async flow => {
  await writeFiles(projectDir, { ...layout, 'nimba.yml': flows })
  const project = await Project.load(projectDir)
  await expect(project.publish(flow, '1.0', join(projectDir, 'release'))).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE', message: expect.stringContaining('Set paths instead.') })
})

it('names the tasks of a group', async () => {
  const taskDefinitions = { b: { group: 'Sites' }, c: { group: 'Data' }, a: { group: 'Sites' } }
  const run = (group_name: string) => new RetrieveTasks({ projectDir, taskDefinitions } as never, { group_name }).run()
  expect((await run('Sites')).data).toEqual({ result: ['a', 'b'] })
  expect((await run('Nothing')).error).toMatchObject({ code: 'GROUP_NOT_FOUND' })
})
