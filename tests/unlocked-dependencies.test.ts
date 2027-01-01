import { tmpdir } from 'node:os'
import JSZip from 'jszip'
import { afterEach, expect, it } from 'vitest'
import { CreatePackageVersion } from '../src/tasks/package-version.js'
import { gitHubProject } from './github.js'
import { writeFiles } from './metadata.js'
import { localOrg, records } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const manifest = (type = 'ApexClass') => `<?xml version="1.0"?><Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>*</members><name>${type}</name></types><version>64.0</version></Package>`
const npsp = '04t000000000001AAA'
const versionOf = (number: number) => `04t00000000010${number}AAA`

/** A project on GitHub, and a Dev Hub that numbers the versions it builds. It fails to build the one numbered `failing`. */
async function setUp({ failing = 0 } = {}) {
  const zip = new JSZip()
  zip.file('o-app-1/extra/package.xml', manifest())
  zip.file('o-app-1/extra/B.cls', '%%%NAMESPACE%%%A')
  const project = await gitHubProject({ 'GET zipball/abc': await zip.generateAsync({ type: 'nodebuffer' }) })
  closing.push(project.close)
  await writeFiles(project.projectDir, { 'src/package.xml': manifest(), 'src/A.cls': 'A', 'unpackaged/pre/first/package.xml': manifest(), 'unpackaged/pre/first/C.cls': 'C', 'other/pre/second/package.xml': manifest() })
  let builds = 0
  const hub = await localOrg(({ soql, path, body }) => {
    const id = /Id = '05i(\d)'/.exec(soql ?? '')?.[1]
    if (soql?.includes('FROM Package2VersionCreateRequest ')) return records(...soql.includes('Tag') ? [] : builds === failing ? [{ Status: 'Error' }] : [{ Status: 'Success', Package2VersionId: `05i${builds}` }])
    if (soql?.includes('FROM Package2VersionCreateRequestError')) return records({ Message: 'B.cls: no.' })
    if (soql?.includes('FROM Package2Version ')) return records(...id ? [{ Id: `05i${id}`, SubscriberPackageVersionId: versionOf(Number(id)), MajorVersion: 0, MinorVersion: 1, PatchVersion: 0, BuildNumber: 1, IsReleased: false }] : [])
    if (soql?.includes('FROM SubscriberPackageVersion ')) return records({ SubscriberPackageId: '033' })
    if (soql?.includes('FROM SubscriberPackage ')) return records({ NamespacePrefix: 'npsp' })
    if (soql) return records()
    if (path.endsWith('/Package2VersionCreateRequest')) builds++
    return { id: path.endsWith('/Package2') ? `package ${body.Name}` : 'request', success: true, errors: [] }
  })
  closing.push(hub.close)
  const build = (options: object) => new CreatePackageVersion({ projectDir: project.projectDir, org: hub.org } as never, {
    path: 'src', package_name: 'App', package_type: 'Managed', namespace: 'app', version_type: 'minor',
    dependencies: [{ version_id: npsp }, { github: project.url, ref: 'abc', subfolder: 'extra', namespace_inject: 'npsp' }], ...options,
  }).run()
  /** What each request asked the Dev Hub to build. */
  const built = () => Promise.all(hub.received.filter(({ path, soql }) => !soql && path.endsWith('/Package2VersionCreateRequest')).map(async ({ body }) => {
    const info = await JSZip.loadAsync(body.VersionInfo, { base64: true })
    const files = await JSZip.loadAsync(await info.file('package.zip')!.async('nodebuffer'))
    const { dependencies = [], versionName } = JSON.parse(await info.file('package2-descriptor.json')!.async('text'))
    return { package: body.Package2Id, validated: !body.SkipValidation, versionName, key: body.InstallKey, files, needs: dependencies.map((found: { subscriberPackageVersionId: string }) => found.subscriberPackageVersionId) }
  }))
  return { ...project, build, built, hub }
}

it('builds an unlocked package from each source dependency and unpackaged folder, each needing the ones before it', async () => {
  const { build, built, hub } = await setUp()
  const result = await build({ create_unlocked_dependency_packages: true, install_key: 'k' })
  expect(result.error).toBeUndefined()
  expect(result.data).toMatchObject({ package2_version_id: '05i3', subscriber_package_version_id: versionOf(3), dependencies: [npsp, versionOf(1), versionOf(2)].map(version_id => ({ version_id })) })
  const [extra, first, app] = await built()
  expect(extra).toMatchObject({ package: 'package o/app extra', versionName: 'Auto', validated: true, needs: [npsp], key: 'k' })
  // npsp is installed before it, so its token gets the prefix.
  expect(await extra!.files.file('B.cls')!.async('text')).toBe('npsp__A')
  expect(first).toMatchObject({ package: 'package o/app unpackaged/pre/first', needs: [npsp, versionOf(1)] })
  expect(app).toMatchObject({ package: 'package App', needs: [npsp, versionOf(1), versionOf(2)], key: 'k' })
  const packages = hub.received.filter(({ path, soql }) => !soql && path.endsWith('/Package2')).map(({ body }) => [body.ContainerOptions, body.NamespacePrefix])
  expect(packages).toEqual([['Unlocked', 'app'], ['Unlocked', 'app'], ['Managed', 'app']])
})

it('leaves source out unless told to build it, and for a version that is not validated', async () => {
  const { build, built } = await setUp()
  expect((await build({})).data).toMatchObject({ dependencies: [{ version_id: npsp }] })
  expect((await build({ create_unlocked_dependency_packages: true, skip_validation: true })).data).toMatchObject({ dependencies: [] })
  expect((await built()).map(version => version.package)).toEqual(['package App', 'package App'])
})

it('names the versions that exist when a later package fails, and does not build the one that needs it', async () => {
  const { build, built } = await setUp({ failing: 2 })
  expect((await build({ create_unlocked_dependency_packages: true, unpackaged_directory: 'other/' })).error).toMatchObject({ code: 'DEPENDENCY_FAILED', message: expect.stringMatching(new RegExp(`o/app other/pre/second was not built\\. B\\.cls: no\\..*${versionOf(1)}`)) })
  expect(await built()).toHaveLength(2)
})

it('zips static resources into the package, and leaves feature parameters out of an unlocked one', async () => {
  const { build, built, projectDir } = await setUp()
  await writeFiles(projectDir, {
    'src/package.xml': manifest('FeatureParameterBoolean').replace('</types>', '</types><types><members>Old</members><name>StaticResource</name></types>'),
    'src/featureParameters/On.featureParameterBoolean': '<a/>', 'src/staticresources/Old.resource': 'old',
    'assets/App/js/app.js': 'code', 'assets/App.resource-meta.xml': '<StaticResource/>',
  })
  const options = { package_type: 'Unlocked', dependencies: [], static_resource_path: 'assets' }
  expect((await build(options)).error).toBeUndefined()
  const [{ files }] = await built() as [Awaited<ReturnType<typeof built>>[0]]
  expect(Object.keys(files.files).filter(name => !name.endsWith('/')).sort()).toEqual(['A.cls', 'package.xml', 'staticresources/App.resource', 'staticresources/App.resource-meta.xml', 'staticresources/Old.resource'])
  const xml = await files.file('package.xml')!.async('text')
  expect(xml).not.toContain('FeatureParameter')
  expect(xml.replace(/\s/g, '')).toContain('<types><members>Old</members><members>App</members><name>StaticResource</name></types>')
  const resource = await JSZip.loadAsync(await files.file('staticresources/App.resource')!.async('nodebuffer'))
  expect(await resource.file('js/app.js')!.async('text')).toBe('code')
  expect((await build({ ...options, static_resource_path: tmpdir() + '/none' })).error).toMatchObject({ code: 'PATH_NOT_FOUND' })
})
