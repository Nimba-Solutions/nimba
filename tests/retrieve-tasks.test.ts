import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger, type Logger } from '@db-lyon/flowkit'
import { Org as SalesforceOrg, SfProject } from '@salesforce/core'
import { SourceTracking } from '@salesforce/source-tracking'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { retrieveInto } from '../src/tasks/source-changes.js'
import { metadataOrg, runInOrg, writeFiles } from './metadata.js'
import { records } from './server.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})

const xml = (type: string, content: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">${content}</${type}>\n`
const configure = (config: object) => writeFiles(directory, { 'nimba.yml': JSON.stringify(config) })
const read = (name: string) => readFile(join(directory, name), 'utf8')
type Given = Parameters<typeof runInOrg>[1]

async function run(task: string, given: Given, options = {}) {
  const { result, received } = await runInOrg(directory, given, (project, org) => project.runTask(task, options, { org }))
  const bodies = received.map(({ body }) => String(body)).filter(body => /<(retrieve|listMetadata|describeMetadata)\b/.test(body))
  return { result, bodies }
}
const all = (text: string | undefined, tag: string) => [...(text ?? '').matchAll(new RegExp(`<${tag}>([^<]*)<`, 'g'))].map(([, value]) => value)

it('retrieves the package that nimba.yml names over a folder, with tokens for its namespace, and keeps the other files', async () => {
  await configure({ project: { package: { name: 'App', api_version: 60 } } })
  await writeFiles(directory, { 'src/README.md': 'Notes', 'src/classes/A.cls': 'old' })
  const { result, bodies } = await run('retrieve_src', { retrieved: { 'package.xml': xml('Package', ''), 'classes/A.cls': 'class A { app__Thing__c x; }' } }, { namespace_tokenize: 'app' })
  expect(result.data).toEqual({ not_retrieved: [] })
  expect([all(bodies[0], 'packageNames'), all(bodies[0], 'apiVersion')]).toEqual([['App'], ['60']])
  expect(await read('src/classes/A.cls')).toBe('class A { %%%NAMESPACE%%%Thing__c x; }')
  expect((await readdir(join(directory, 'src'))).sort()).toEqual(['README.md', 'classes', 'package.xml'])
})

it('retrieves what a package.xml lists, with the version the file has, and removes a namespace', async () => {
  await configure({})
  await writeFiles(directory, { 'some.xml': xml('Package', '<types><members>*</members><name>NewKind</name></types><version>58.0</version>') })
  const retrieved = { 'package.xml': xml('Package', ''), 'classes/A.cls': 'app__Thing__c' }
  const { result, bodies } = await run('retrieve_unpackaged', { retrieved }, { package_xml: 'some.xml', path: 'out', namespace_strip: 'app' })
  expect(result.error).toBeUndefined()
  expect([all(bodies[0], 'version'), all(bodies[0], 'members'), all(bodies[0], 'name')]).toEqual([['58.0'], ['*'], ['NewKind']])
  expect(await read('out/classes/A.cls')).toBe('Thing__c')
})

const component = (type: string, name: string) =>
  `<result><type>${type}</type><fullName>${name}</fullName><lastModifiedByName>Ada</lastModifiedByName><lastModifiedDate>2026-01-02T00:00:00.000Z</lastModifiedDate></result>`

it('retrieves report and dashboard folders with everything in them', async () => {
  await configure({ tasks: { it: { class_path: 'nimba.RetrieveReportsAndDashboards', options: { path: 'out' } } } })
  const given = { retrieved: { 'package.xml': xml('Package', '') }, listed: () => component('Report', 'Sales/One') + component('Dashboard', 'Board/Two') }
  const { result, bodies } = await run('it', given, { report_folders: 'Sales', dashboard_folders: ['Board'] })
  expect(result.error).toBeUndefined()
  expect(all(bodies[0], 'folder')).toEqual(['Sales', 'Board'])
  expect(all(bodies[1], 'members')).toEqual(['Sales', 'Sales/One', 'Board', 'Board/Two'])
  expect((await run('it', given)).result.error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

const reportOf = (rows: string) => `# Report\n\n| Metadata Type | Metadata API | Source Tracking |\n|---|---|---|\n${rows}\n`
/** Salesforce publishes 63.0 under its number, and the newest version, 64.0, at the address without one. */
function publishReports(rows: string) {
  vi.stubGlobal('fetch', async (url: string) => /\/v64\.0\//.test(url) ? new Response('', { status: 404 }) : new Response(/\/v63\.0\//.test(url) ? reportOf('') : reportOf(rows)))
}
const rows = '| [Tag](tag.md) | ✓ |  |\n| ApexClass | ✓ | ✓ |\n| [Settings](s.md) |  |  |\n| Elsewhere | ✓ |  |'
const describe = ['Tag', 'ApexClass', 'Settings'].map(name => `<metadataObjects><xmlName>${name}</xmlName></metadataObjects>`).join('')
const listed = (body: string) => body.includes('describeMetadata') ? `<result>${describe}</result>` : component('Tag', 'One') + component('Tag', 'Two')

it("lists the org's types and components that Salesforce's newest coverage report leaves out of source tracking", async () => {
  await configure({})
  publishReports(rows)
  expect((await run('list_nonsource_trackable_metadatatypes', { listed })).result.data).toEqual({ result: ['Tag'] })
  const { result, bodies } = await run('list_nonsource_trackable_components', { listed })
  expect(all(bodies.at(-1), 'type')).toEqual(['Tag'])
  expect(result.data).toEqual({ components: ['One', 'Two'].map(name => ({ type: 'Tag', name, lastModifiedByName: 'Ada', lastModifiedDate: expect.stringContaining('2026-01-02') })) })
})

const sfdxProject = { 'sfdx-project.json': '{"packageDirectories":[{"path":"force-app","default":true}]}', 'force-app/.gitkeep': '' }

it('retrieves changed profiles whole into an output folder, in source format and apart from the package directories', async () => {
  await writeFiles(directory, sfdxProject)
  const row = (soql: string): object[] => soql.includes('FROM Profile') ? [{ Id: '00eA', Name: 'System Administrator' }]
    : soql.includes('FROM SetupEntityAccess') ? [{ SetupEntityId: '01pA', SetupEntityType: 'ApexClass' }] : soql.includes('FROM ApexClass') ? [{ Name: 'Tool' }] : []
  const { org, received, close } = await metadataOrg({
    retrieved: { 'package.xml': xml('Package', ''), 'profiles/Admin.profile': xml('Profile', '<custom>false</custom>') },
    reply: ({ soql }) => records(...row(soql ?? '')), listed: () => '<result><type>Profile</type><fullName>Admin</fullName><id>00eA</id></result>',
  })
  try {
    const missing = await retrieveInto({ org, project: await SfProject.resolve(directory), projectDir: directory }, [{ type: 'Profile', name: 'Admin' }],
      { path: 'ignored', output_dir: 'out', retrieve_complete_profile: true })
    expect(missing).toEqual([])
  } finally {
    await close()
  }
  const requests = received.map(({ body }) => String(body)).filter(body => body.includes('<unpackaged>'))
  expect(requests.map(body => all(body, 'members').sort())).toEqual([['Admin'], ['Admin', 'Tool']])
  expect((await readdir(directory)).sort()).toEqual(['force-app', 'out', 'sfdx-project.json'])
  expect(await readdir(join(directory, 'out'), { recursive: true })).toContain(join('main', 'default', 'profiles', 'Admin.profile-meta.xml'))
  expect(await readdir(join(directory, 'force-app'))).toEqual(['.gitkeep'])
})

it('reports the size of the snapshot, not just the changes since the previous one', async () => {
  await configure({})
  await writeFiles(directory, sfdxProject)
  const info = vi.fn()
  const logger: Logger = { ...noopLogger, info, child: () => logger }
  const { result } = await runInOrg(directory, {}, (project, org) => {
    const scratch = new SalesforceOrg()
    vi.spyOn(scratch, 'getOrgId').mockReturnValue('00D000000000001')
    vi.spyOn(SalesforceOrg, 'create').mockResolvedValue(scratch)
    vi.spyOn(SourceTracking.prototype, 'getChanges').mockResolvedValue([{ origin: 'remote', filename: [] }])
    vi.spyOn(SourceTracking.prototype, 'resetRemoteTracking').mockResolvedValue(45)
    return project.runTask('snapshot_changes', {}, { org, logger })
  })
  expect(result.error).toBeUndefined()
  expect(info).toHaveBeenCalledWith('Saved a snapshot of 45 source members.', { summary: '45 members' })
})

it('marks the changes it lists as seen, with each file of a Lightning component, only when snapshot is set', async () => {
  await configure({})
  await writeFiles(directory, sfdxProject)
  const updateRemoteTracking = vi.fn()
  const card = { type: 'LightningComponentBundle', name: 'card' }
  const found = [{ type: 'ApexClass', name: 'A' }, { type: 'ApexClass', name: 'Other' }, card, card]
  const list = (options: Record<string, unknown>) => runInOrg(directory, {
    reply: () => records(...['card/card.js', 'cardList/cardList.js'].map(MemberName => ({ MemberType: 'LightningComponentResource', MemberName }))),
  }, (project, org) => {
    vi.spyOn(SalesforceOrg, 'create').mockResolvedValue({} as never)
    vi.spyOn(SourceTracking, 'create').mockResolvedValue({ getChanges: async () => found, updateRemoteTracking } as never)
    return project.runTask('list_changes', { exclude: 'Other', ...options }, { org })
  })
  expect((await list({})).result.data).toEqual({ changes: [found[0], found[2]] })
  expect(updateRemoteTracking).not.toHaveBeenCalled()
  expect((await list({ snapshot: true })).result.data).toEqual({ changes: [found[0], found[2]] })
  expect(updateRemoteTracking.mock.calls[0]![0].map(({ type, fullName, filePath }: Record<string, string>) => [type, fullName, filePath])).toEqual([
    ['ApexClass', 'A', undefined], ['LightningComponentBundle', 'card', undefined], ['LightningComponentBundle', 'card', 'card/card.js']])
})

it('leaves out what project.source.ignore names, besides what exclude does', async () => {
  await configure({ project: { source: { ignore: ['^ApexClass: Bad', 'Worse'] } } })
  await writeFiles(directory, sfdxProject)
  const classes = () => ['Good', 'Bad', 'Worse', 'Other'].map(name => component('ApexClass', name)).join('')
  const { result } = await run('retrieve_nonsource_trackable', { retrieved: { 'package.xml': xml('Package', '') }, listed: classes }, { metadata_types: 'ApexClass', exclude: 'Other' })
  expect(result.data).toMatchObject({ components: [{ name: 'Good' }] })
})

it('retrieves only the untracked components that match', async () => {
  await configure({})
  await writeFiles(directory, sfdxProject)
  const classes = () => component('ApexClass', 'Good') + component('ApexClass', 'Bad')
  const retrieved = { 'package.xml': xml('Package', ''), 'classes/Good.cls': 'class Good {}', 'classes/Good.cls-meta.xml': xml('ApexClass', '<apiVersion>60.0</apiVersion>') }
  const { result, bodies } = await run('retrieve_nonsource_trackable', { retrieved, listed: classes }, { metadata_types: 'ApexClass', exclude: 'Bad$', api_version: 60 })
  expect(result.data).toMatchObject({ components: [{ name: 'Good' }] })
  expect(all(bodies.at(-1), 'members')).toEqual(['Good'])
  expect(await read('force-app/main/default/classes/Good.cls')).toBe('class Good {}')
})
