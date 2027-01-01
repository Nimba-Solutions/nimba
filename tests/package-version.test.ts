import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CreatePackageVersion, PromotePackageVersion } from '../src/tasks/package-version.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await mkdir(join(projectDir, 'src'))
  await writeFile(join(projectDir, 'src/package.xml'), '<Package><types><members>*</members><name>ApexClass</name></types><version>64.0</version></Package>')
  await writeFile(join(projectDir, 'src/A.cls'), '%%%NAMESPACED_ORG%%%Thing')
})
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const row = (id: string, IsReleased: boolean) => ({ Id: `05i ${id}`, SubscriberPackageVersionId: id, MajorVersion: 1, MinorVersion: 2, PatchVersion: 0, BuildNumber: 3, IsReleased })

/** A Dev Hub that answers a query for an object with its rows. */
async function hub(rows: Record<string, object[]>) {
  const server = await localOrg(({ soql }) => soql
    ? records(...rows[/FROM (\w+)/.exec(soql)![1]!] ?? []) : { id: 'new', success: true, errors: [] })
  close = server.close
  const writes = () => server.received.filter(request => !request.soql)
  return { context: { projectDir, org: server.org } as never, writes }
}
const success = { Status: 'Success', Package2VersionId: '05i' }
const options = { path: 'src', package_name: 'App', package_type: 'Managed' as const, namespace: 'app' }

it('creates the package and builds the next version of it', async () => {
  const { context, writes } = await hub({ Package2VersionCreateRequest: [{ ...success }], Package2Version: [row('04tA', false)] })
  const result = await new CreatePackageVersion(context, { ...options, version_type: 'minor', force_upload: true, install_key: 'k', dependencies: ['04tB'] }).run()
  expect(result).toMatchObject({ success: true, data: { package_id: 'new', subscriber_package_version_id: '04tA', version_number: '1.2.0.3', install_key: 'k' } })
  const [created, request] = writes()
  expect(created).toMatchObject({ path: expect.stringMatching(/tooling\/sobjects\/Package2$/), body: { Name: 'App', ContainerOptions: 'Managed', NamespacePrefix: 'app' } })
  expect(request!.body).toMatchObject({ Package2Id: 'new', InstallKey: 'k', SkipValidation: false, CalculateCodeCoverage: true })
  const info = await JSZip.loadAsync(request!.body.VersionInfo, { base64: true })
  expect(JSON.parse(await info.file('package2-descriptor.json')!.async('text')))
    .toMatchObject({ id: 'new', versionNumber: '1.3.0.NEXT', dependencies: [{ subscriberPackageVersionId: '04tB' }] })
  const source = await JSZip.loadAsync(await info.file('package.zip')!.async('nodebuffer'))
  expect(await source.file('A.cls')!.async('text')).toBe('app__Thing')
})

it('builds in an org with the features and settings of a definition file', async () => {
  await writeFile(join(projectDir, 'release.json'), JSON.stringify({ orgName: 'App', edition: 'Developer', features: ['Communities'], settings: { chatterSettings: { enableChatter: true } } }))
  const { context, writes } = await hub({ Package2: [{ Id: '0Ho' }], Package2VersionCreateRequest: [{ ...success }], Package2Version: [row('04tA', false)] })
  expect((await new CreatePackageVersion(context, { ...options, force_upload: true, org_definition: 'release.json' }).run()).error).toBeUndefined()
  const info = await JSZip.loadAsync(writes()[0]!.body.VersionInfo, { base64: true })
  const descriptor = JSON.parse(await info.file('package2-descriptor.json')!.async('text'))
  expect(descriptor).toMatchObject({ id: '0Ho', edition: 'Developer', features: ['Communities'] })
  expect(descriptor).not.toHaveProperty('orgName')
  const settings = await JSZip.loadAsync(await info.file('settings.zip')!.async('nodebuffer'))
  expect(await settings.file('settings/Chatter.settings')!.async('text')).toContain('<enableChatter>true</enableChatter>')
  expect(await settings.file('package.xml')!.async('text')).toContain('<members>Chatter</members>')
})

it('uses a version that already has the same files', async () => {
  const { context, writes } = await hub({ Package2: [{ Id: '0Ho' }], Package2VersionCreateRequest: [{ Id: '08c', ...success }], Package2Version: [row('04tA', false)] })
  expect(await new CreatePackageVersion(context, options).run()).toMatchObject({ success: true, data: { package_id: '0Ho', request_id: '08c' } })
  expect(writes()).toEqual([])
})

it("fails with Salesforce's reasons when the build fails", async () => {
  const { context } = await hub({
    Package2: [{ Id: '0Ho' }], Package2VersionCreateRequest: [{ Id: '08c', Status: 'Error' }], Package2VersionCreateRequestError: [{ Message: 'A.cls: no.' }, { Message: 'B.cls: no.' }],
  })
  expect((await new CreatePackageVersion(context, options).run()).error).toMatchObject({ code: 'PACKAGE_BUILD_FAILED', message: 'A.cls: no.\nB.cls: no.' })
})

it('promotes a version, and nothing that is already released', async () => {
  const fresh = await hub({ Package2Version: [row('04tA', false)], SubscriberPackageVersion: [{ Dependencies: null }] })
  expect(await new PromotePackageVersion(fresh.context, { version_id: '04tA' }).run()).toMatchObject({ success: true, data: { version_number: '1.2.0.3' } })
  expect(fresh.writes()).toMatchObject([{ method: 'PATCH', body: { IsReleased: true } }])
  await close()
  const released = await hub({ Package2Version: [row('04tA', true)], SubscriberPackageVersion: [{ Dependencies: null }] })
  expect(await new PromotePackageVersion(released.context, { version_id: '04tA' }).run()).toMatchObject({ success: true })
  expect(released.writes()).toEqual([])
})

it('refuses to promote a version before the ones it needs', async () => {
  const { context, writes } = await hub({ Package2Version: [row('04tA', false)], SubscriberPackageVersion: [{ Dependencies: { ids: [{ subscriberPackageVersionId: '04tB' }] } }] })
  expect((await new PromotePackageVersion(context, { version_id: '04tA' }).run()).error).toMatchObject({ code: 'DEPENDENCY_NOT_RELEASED' })
  expect(writes()).toEqual([])
})
