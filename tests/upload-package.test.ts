import { afterEach, expect, it } from 'vitest'
import { UploadPackage } from '../src/tasks/upload-package.js'
import { localOrg, records } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

type State = { latest?: object; uploaded?: object; request?: object; packages?: object[] }
const version = (MajorVersion: number, MinorVersion: number, ReleaseState: string, BuildNumber = 1, PatchVersion = 0) => ({ MajorVersion, MinorVersion, PatchVersion, BuildNumber, ReleaseState })
const done = { Status: 'SUCCESS', MetadataPackageVersionId: '04tNew', Errors: null }

/** A packaging org whose latest version is `latest`, and which ends an upload as `request` says. */
async function packagingOrg({ latest, uploaded = version(1, 3, 'Beta', 7), request = done, packages = [{ Id: '033' }] }: State = {}) {
  const server = await localOrg(({ soql }) => {
    if (!soql) return { id: '0HD', success: true, errors: [] }
    if (soql.includes('FROM MetadataPackageVersion WHERE Id')) return records(uploaded)
    if (soql.includes('FROM MetadataPackageVersion')) return records(...latest ? [latest] : [])
    if (soql.includes('FROM MetadataPackage ')) return records(...packages)
    if (soql.includes('FROM PackageUploadRequest')) return records(request)
    if (soql.includes('FROM ApexTestResult')) return records({ ApexClass: { Name: 'ATest' }, MethodName: 'adds', Message: 'Wrong sum' })
    return records({ SubscriberPackage: { NamespacePrefix: 'npsp' }, SubscriberPackageVersionId: '04tNpsp', SubscriberPackageVersion: { MajorVersion: 3, MinorVersion: 1, PatchVersion: 0, BuildNumber: 1, IsBeta: false } })
  })
  close = server.close
  const run = (options = {}) => new UploadPackage({ projectDir: '.', org: server.org } as never, { name: 'Beta', namespace: 'app', ...options }).run()
  return { run, writes: () => server.received.filter(({ soql }) => !soql).map(({ body }) => body) }
}

it('uploads the next version, and returns its number, its ID and the IDs of what it needs', async () => {
  const { run, writes } = await packagingOrg({ latest: version(1, 2, 'Released') })
  expect(await run({ dependencies: [{ namespace: 'npsp', version: '3.1' }], password: 'k' })).toMatchObject({
    success: true, data: { version_number: '1.3 (Beta 7)', version_id: '04tNew', package_id: '033', dependencies: [{ version_id: '04tNpsp' }] } })
  expect(writes()).toEqual([{ MetadataPackageId: '033', VersionName: 'Beta', IsReleaseVersion: false, MajorVersion: 1, MinorVersion: 3, Password: 'k' }])
})

it.each([
  ['the first version', undefined, {}, '1.0'],
  ['another build of a beta', version(1, 2, 'Beta'), {}, '1.2'],
  ['a new major version', version(1, 2, 'Beta'), { major_version: 2 }, '2.0'],
  ['a chosen minor version', version(1, 2, 'Released'), { minor_version: 5 }, '1.5'],
])('chooses the number of %s', async (_, latest, options, expected) => {
  const { run, writes } = await packagingOrg({ latest })
  await run({ ...options, production: true })
  expect(writes().map(({ MajorVersion, MinorVersion, IsReleaseVersion }) => [`${MajorVersion}.${MinorVersion}`, IsReleaseVersion])).toEqual([[expected, true]])
})

it('uploads nothing when the number is taken, a dependency has no ID, or the package is missing', async () => {
  const { run, writes } = await packagingOrg({ latest: version(2, 2, 'Released') })
  for (const options of [{ minor_version: 2 }, { major_version: 1 }]) expect((await run(options)).error).toMatchObject({ code: 'INVALID_VERSION' })
  // The org has version 3.1 of npsp, and another version would have another ID.
  expect((await run({ dependencies: [{ namespace: 'npsp', version: '3.0' }] })).error).toMatchObject({ code: 'DEPENDENCY_WITHOUT_ID' })
  expect(writes()).toEqual([])
  await close()
  const empty = await packagingOrg({ packages: [] })
  expect((await empty.run()).error).toMatchObject({ code: 'PACKAGE_NOT_FOUND' })
  expect(empty.writes()).toEqual([])
})

it('names the Apex tests that stopped the upload', async () => {
  const { run } = await packagingOrg({ request: { Status: 'ERROR', MetadataPackageVersionId: null, Errors: { errors: [{ message: 'ApexTestFailure' }] } } })
  expect((await run()).error).toMatchObject({ code: 'PACKAGE_UPLOAD_FAILED', message: expect.stringContaining('ATest.adds: Wrong sum') })
})
