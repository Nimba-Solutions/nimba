import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, expect, it } from 'vitest'
import { CreatePackageVersion, PromotePackageVersion } from '../src/tasks/package-version.js'
import { gitHubProject, released, type Answers } from './github.js'
import { localOrg, records } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const ids = { ancestor: '04t000000000001AAA', beta: '04t000000000002AAA', needed: '04t000000000003AAA' }

/** A project on GitHub, and a Dev Hub that builds what it is asked to. */
async function setUp(answers: Answers) {
  const project = await gitHubProject(answers)
  closing.push(project.close)
  await mkdir(join(project.projectDir, 'src'))
  await project.write('src/package.xml', '<Package><types><members>*</members><name>ApexClass</name></types><version>64.0</version></Package>')
  const hub = await localOrg(({ soql }) => {
    if (soql?.includes('FROM Package2VersionCreateRequest')) return records({ Status: 'Success', Package2VersionId: '05i' })
    if (soql?.includes('FROM Package2Version')) {
      return records({ Id: '05i', SubscriberPackageVersionId: ids.beta, MajorVersion: 1, MinorVersion: 3, PatchVersion: 0, BuildNumber: 1, IsReleased: soql.includes(ids.needed) })
    }
    if (soql?.includes('FROM SubscriberPackageVersion')) return records({ Dependencies: { ids: [{ subscriberPackageVersionId: ids.needed }] } })
    if (soql) return records()
    return { id: 'new', success: true, errors: [] }
  })
  closing.push(hub.close)
  const context = { projectDir: project.projectDir, org: hub.org } as never
  const descriptor = async () => {
    const request = hub.received.find(({ path }) => path.endsWith('/Package2VersionCreateRequest'))
    const info = await JSZip.loadAsync(request!.body.VersionInfo, { base64: true })
    return JSON.parse(await info.file('package2-descriptor.json')!.async('text'))
  }
  return { context, descriptor, hub }
}
const latest = { version_base: 'latest_github_release', ancestor_id: 'latest_github_release', prefix_release: 'rel/', version_type: 'minor' as const }
const options = { path: 'src', package_name: 'App', package_type: 'Managed' as const, namespace: null, force_upload: true, ...latest }

const production = released('rel/1.2.0.4', 'Winter', { message: `Release\n\nversion_id: ${ids.ancestor}\n\npackage_type: 2GP` })

it('counts from the latest release on GitHub, makes it the ancestor, and records the versions it needs', async () => {
  const { context, descriptor, hub } = await setUp({ ...production, 'GET releases/latest': production['GET releases/tags/rel/1.2.0.4'] })
  const result = await new CreatePackageVersion(context, { ...options, dependencies: [{ version_id: ids.needed }] }).run()
  expect(result).toMatchObject({ success: true, data: { version_number: '1.3.0.1', dependencies: [{ version_id: ids.needed }] } })
  expect(await descriptor()).toMatchObject({ versionNumber: '1.3.0.NEXT', ancestorId: '05i', dependencies: [{ subscriberPackageVersionId: ids.needed }] })
  expect(hub.received.some(({ soql }) => soql?.includes(`SubscriberPackageVersionId = '${ids.ancestor}'`))).toBe(true)
})

it('starts at 0.1.0 without an ancestor when nothing is released, and leaves out dependencies it cannot check', async () => {
  const { context, descriptor } = await setUp({})
  const result = await new CreatePackageVersion(context, { ...options, skip_validation: true, dependencies: [{ namespace: 'npsp', version: '3.1' }] }).run()
  expect(result).toMatchObject({ success: true, data: { dependencies: [] } })
  const built = await descriptor()
  expect(built).toMatchObject({ versionNumber: '0.1.0.NEXT', ancestorId: '' })
  expect(built).not.toHaveProperty('dependencies')
})

it('does not build when it cannot tell the ID of a package it needs', async () => {
  const { context, hub } = await setUp({})
  const { error } = await new CreatePackageVersion(context, { ...options, dependencies: [{ namespace: 'npsp', version: '3.1' }] }).run()
  expect(error).toMatchObject({ code: 'DEPENDENCY_WITHOUT_ID', message: expect.stringContaining('npsp 3.1') })
  expect(hub.received.filter(({ soql }) => !soql)).toEqual([])
})

it('promotes the newest beta release, whatever order GitHub lists them in', async () => {
  const old = released('beta/1.1', 'Old', { published: '2026-01-01T00:00:00Z' })
  const recent = released('beta/1.3', 'New', { published: '2026-03-01T00:00:00Z', message: `version_id: ${ids.beta}` })
  const { context, hub } = await setUp({ ...old, ...recent, ...production,
    'GET releases': [old['GET releases/tags/beta/1.1'], { ...production['GET releases/tags/rel/1.2.0.4'] as object, published_at: '2026-04-01T00:00:00Z' }, recent['GET releases/tags/beta/1.3']] })
  expect(await new PromotePackageVersion(context, { prefix_beta: 'beta/' }).run())
    .toMatchObject({ success: true, data: { version_id: ids.beta, version_number: '1.3.0.1', dependencies: [{ version_id: ids.needed }] } })
  expect(hub.received.filter(({ method }) => method === 'PATCH')).toMatchObject([{ body: { IsReleased: true } }])
})
