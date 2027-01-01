import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { afterEach, expect, it, vi } from 'vitest'
import * as devHubs from '../src/orgs/dev-hub.js'
import { Project } from '../src/project.js'
import { Org } from '../src/salesforce/org.js'
import { withDependencies, type ResolutionOptions } from '../src/tasks/dependency-options.js'
import { gitHubProject, released, type Answers } from './github.js'
import { writeFiles } from './metadata.js'
import { localOrg, records } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const close of closing.splice(0)) await close() })
const [alpha, beta] = ['0Ho000000000001AAA', '0Ho000000000002AAA']
const idOf = (number: number) => `04t00000000000${number}AAA`
type Version = { of: string; build: number; id: string; branch?: string; released?: boolean; deprecated?: boolean }

/** A Dev Hub with these builds of version 1.2.0, which answers only the queries that Nimba sends. */
async function devHub(versions: Version[]) {
  const { org, received, close } = await localOrg(({ soql = '' }) => {
    const [, of] = /Package2Id = '(\w+)' AND MajorVersion = 1 AND MinorVersion = 2 AND PatchVersion = 0/.exec(soql)!
    const [, branch] = /Branch = (?:'([^']*)'|null)/.exec(soql) ?? []
    const [, build] = /BuildNumber = (\d+)/.exec(soql) ?? []
    const found = versions.filter(version => version.of === of && (soql.includes('IsReleased = true') ? version.released : version.branch === branch)
      && !(soql.includes('IsDeprecated != true') && version.deprecated) && (build === undefined || version.build === Number(build)))
    return soql.includes('MAX(') ? records({ expr0: found.length ? Math.max(...found.map(({ build }) => build)) : null })
      : records(...found.map(({ id }) => ({ SubscriberPackageVersionId: id })))
  })
  closing.push(close)
  return { org, received }
}

/** Resolves dependencies of a project on GitHub, whose own repository is also the only one it can depend on. */
async function setUp({ answers = {}, archive = {}, versions = [] }: { answers?: Answers; archive?: Record<string, string>; versions?: Version[] } = {}) {
  const zip = new JSZip()
  for (const [file, content] of Object.entries(archive)) zip.file(`o-app-1/${file}`, content)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const project = await gitHubProject({ 'GET zipball/head': bytes, [`GET zipball/${'c'.repeat(40)}`]: bytes, 'GET commits/HEAD': { sha: 'head', parents: [] }, ...answers }, { branch: 'feature/12__x' })
  closing.push(project.close)
  const hub = await devHub(versions)
  const resolve = (dependencies: object[], options: ResolutionOptions = {}) =>
    withDependencies(dependencies, options, { projectDir: project.projectDir, logger: noopLogger, devHub: async () => hub.org }, async items =>
      items.map(item => item.type === 'source' ? item.path : [item.label, 'versionId' in item.version ? item.version.versionId : item.version, item.password_env_name].filter(Boolean)))
  return { ...project, hub, resolve }
}

const sfdxProject = (...packageDirectories: object[]) => JSON.stringify({ packageAliases: { Alpha: alpha, Beta: beta, 'Fixed@1': idOf(1) }, packageDirectories })

it('installs what each package directory of an sfdx-project.json needs, with the versions that the Dev Hub has', async () => {
  const { projectDir, resolve, hub } = await setUp({ versions: [
    { of: alpha, build: 3, id: idOf(3) }, { of: alpha, build: 4, id: idOf(4), branch: 'other' }, { of: alpha, build: 5, id: idOf(5), deprecated: true },
    { of: beta, build: 6, id: idOf(6), branch: 'work', released: true }, { of: beta, build: 7, id: idOf(7), branch: 'work' },
  ] })
  await writeFiles(projectDir, { 'sf/sfdx-project.json': '\uFEFF' + sfdxProject(
    { path: 'one', branch: 'work', dependencies: [{ package: 'Fixed@1' }, { package: 'Alpha', versionNumber: '1.2.0.LATEST' }, { package: 'Beta', versionNumber: '1.2.0.LATEST' }] },
    { path: 'two', dependencies: [{ subscriberPackageVersionId: idOf(2) }, { packageId: alpha, versionNumber: '1.2.0.4', branch: 'other' }] },
    { path: 'three', dependencies: [{ package: 'Beta', versionNumber: '1.2.0.RELEASED' }] },
  ) })
  const project = 'sf/sfdx-project.json'
  // Nothing on the branch work, so the version without a branch counts.
  expect(await resolve([{ project, package_directory: 'one', password_env_names: { 'Fixed@1': 'ONE', [beta]: 'BETA' } }]))
    .toEqual([['Fixed@1', idOf(1), 'ONE'], ['Alpha 1.2.0.3', idOf(3)], ['Beta 1.2.0.7', idOf(7), 'BETA']])
  expect(await resolve([{ project, package_directory: 'two' }, { project, package_directory: 'three' }]))
    .toEqual([[idOf(2), idOf(2)], [`${alpha} 1.2.0.4`, idOf(4)], ['Beta 1.2.0.6', idOf(6)]])
  await expect(resolve([{ project }])).rejects.toMatchObject({ code: 'INVALID_DEPENDENCY', message: expect.stringContaining('of the same package') })
  hub.received.length = 0
  await expect(resolve([{ project, package_directory: 'none' }])).rejects.toMatchObject({ code: 'INVALID_DEPENDENCY' })
  await expect(resolve([{ project: '../sfdx-project.json' }])).rejects.toMatchObject({ code: 'INVALID_DEPENDENCY' })
  expect(hub.received).toEqual([])
})

it('publishes the exact version that the Dev Hub has now, so an install needs no Dev Hub', async () => {
  const { projectDir, hub } = await setUp({ versions: [{ of: alpha, build: 3, id: idOf(3) }] })
  await writeFiles(projectDir, {
    'sfdx-project.json': sfdxProject({ path: 'one', dependencies: [{ package: 'Alpha', versionNumber: '1.2.0.LATEST' }] }),
    'nimba.yml': 'project: { dependencies: [{ project: sfdx-project.json }] }\nflows: { setup: { steps: { 1: { task: update_dependencies } } } }',
  })
  vi.spyOn(devHubs, 'openDevHub').mockResolvedValue({ username: 'hub@example.com' } as never)
  vi.spyOn(Org, 'connect').mockResolvedValue(hub.org)
  const { steps } = await (await Project.load(projectDir)).publish('setup', '1.0.0', join(projectDir, 'release'))
  expect(steps).toMatchObject([{ classPath: 'nimba.InstallPackage', options: { version: idOf(3) } }])
})

it('says which entry of an sfdx-project.json has no version', async () => {
  const { projectDir, resolve } = await setUp()
  await writeFiles(projectDir, { 'sfdx-project.json': sfdxProject({ path: 'one', dependencies: [{ package: 'Alpha', versionNumber: '1.2.0.RELEASED' }] }) })
  await expect(resolve([{ project: 'sfdx-project.json' }])).rejects.toMatchObject({ code: 'PACKAGE_NOT_FOUND', message: expect.stringMatching(/sfdx-project\.json lists .*Alpha.* for one\./) })
})

it('reads the sfdx-project.json of another repository there, and joins the versions that are listed twice', async () => {
  const { resolve, url } = await setUp({ archive: {
    'cumulusci.yml': 'project: { dependencies: [{ project: sfdx-project.json, password_env_names: { Fixed@1: KEY } }] }',
    'sfdx-project.json': sfdxProject({ path: 'main', dependencies: [{ package: 'Fixed@1' }] }), 'src/package.xml': '<Package/>',
  } })
  // CumulusCI deploys the metadata-format folder of a repository that has one, even beside an sfdx-project.json.
  expect(await resolve([{ github: url }, { version_id: idOf(1), package_name: 'Fixed' }])).toEqual([[`Fixed ${idOf(1)}`, idOf(1), 'KEY'], 'src'])
  await expect(resolve([{ github: url }, { version_id: idOf(1), password_env_name: 'OTHER' }])).rejects.toMatchObject({ message: expect.stringContaining('KEY, OTHER') })
})

const [old, latest] = [released('release/1.0', '1.0', { message: `version_id: ${idOf(1)}\npackage_type: 2GP` }), released('release/2.0', '2.0', { message: `version_id: ${idOf(2)}\npackage_type: 2GP` })]
const releases: Answers = { ...old, ...latest, 'GET releases/latest': latest['GET releases/tags/release/2.0'] }
const managed = { 'nimba.yml': 'project: { package: { name: App, namespace: app } }', 'extra/package.xml': '<Package/>' }

it('uses the tag that dependency_pins gives a repository, and refuses a dependency with another tag', async () => {
  const { resolve, url } = await setUp({ answers: releases, archive: managed })
  const pinned = { dependency_pins: [{ github: url, tag: 'release/1.0' }] }
  expect(await resolve([{ github: url }])).toEqual([[`${url} 2.0`, idOf(2)]])
  // A pin holds under a strategy that does not look at tags too.
  for (const resolution_strategy of ['production', 'unlocked']) expect(await resolve([{ github: `${url}/` }], { ...pinned, resolution_strategy })).toEqual([[`${url} 1.0`, idOf(1)]])
  await expect(resolve([{ github: url, tag: 'release/2.0' }], pinned)).rejects.toMatchObject({ code: 'INVALID_DEPENDENCY' })
  await expect(resolve([{ github: url }], { dependency_pins: [{ github: url }] })).rejects.toMatchObject({ code: 'INVALID_DEPENDENCY' })
})

it("follows a project's own strategy, which cannot install the default branch of a managed package", async () => {
  const { resolve, url } = await setUp({ answers: releases, archive: managed })
  const dependency_resolutions = { production: 'newest_commit', resolution_strategies: { newest_commit: ['unmanaged'] } }
  await expect(resolve([{ github: url }], { dependency_resolutions })).rejects.toMatchObject({ code: 'RELEASE_NOT_FOUND' })
  expect(await resolve([{ github: url, unmanaged: true }], { dependency_resolutions })).toEqual(['src'])
})
