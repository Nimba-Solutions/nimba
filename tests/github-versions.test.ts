import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, expect, it } from 'vitest'
import { originRepository } from '../src/github/checkout.js'
import { newestRelease, previousProductionRelease } from '../src/github/releases.js'
import { resolveRelease, type Resolution } from '../src/github/resolution.js'
import { InstallPackage } from '../src/tasks/install-package.js'
import { gitHubProject, released, type Answers } from './github.js'
import { localOrg, records } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const ids = { release: '04t000000000001AAA', beta: '04t000000000002AAA' }

const production = released('release/1.2', '1.2', { message: `version_id: ${ids.release}\n\npackage_type: 1GP`, published: '2026-01-01T00:00:00Z' })
const beta = released('beta/1.3-Beta_1', '1.3 (Beta 1)', { message: `version_id: ${ids.beta}\n\npackage_type: 2GP`, published: '2026-02-01T00:00:00Z' })
const releases: Answers = {
  ...production, ...beta, 'GET releases/latest': production['GET releases/tags/release/1.2'],
  'GET releases': [production['GET releases/tags/release/1.2'], beta['GET releases/tags/beta/1.3-Beta_1']],
}

async function setUp(answers: Answers) {
  const github = await gitHubProject(answers)
  closing.push(github.close)
  const server = await localOrg(({ soql }) => {
    if (soql?.includes('InstalledSubscriberPackage') || soql?.includes("'IN_PROGRESS'")) return records()
    return soql ? records({ Id: '0Hf', Status: 'SUCCESS', Errors: null }) : { id: '0Hf', success: true, errors: [] }
  })
  closing.push(server.close)
  const install = (options: { version: string }) => new InstallPackage({ projectDir: github.projectDir, org: server.org } as never, options).run()
  const installed = () => server.received.flatMap(({ soql, body }) => soql ? [] : [body.SubscriberPackageVersionKey])
  return { ...github, install, installed }
}

it('installs the latest release of the project, or the newest one with betas', async () => {
  const { install, installed, tokens } = await setUp({ ...releases })
  expect((await install({ version: 'latest' })).error).toBeUndefined()
  expect((await install({ version: 'latest_beta' })).error).toBeUndefined()
  expect(installed()).toEqual([ids.release, ids.beta])
  expect(tokens).toEqual(new Set(['Bearer secret']))
})

it('installs the release before the latest one, and never counts a beta', async () => {
  const older = released('release/1.1', '1.1', { message: 'version_id: 04t000000000003AAA', published: '2025-12-01T00:00:00Z' })
  const { install, installed, answers } = await setUp({ ...releases, ...older })
  const [latest, newest] = releases['GET releases'] as object[]
  answers['GET releases'] = [older['GET releases/tags/release/1.1'], { ...newest, prerelease: true }, latest]
  expect((await install({ version: 'previous' })).error).toBeUndefined()
  expect(installed()).toEqual(['04t000000000003AAA'])
})

it('installs nothing when the project has no release, or the release does not say what to install', async () => {
  const { install, installed, answers } = await setUp({})
  expect((await install({ version: 'latest' })).error).toMatchObject({ code: 'RELEASE_NOT_FOUND' })
  Object.assign(answers, released('release/1.2', '1.2'), { 'GET releases/latest': production['GET releases/tags/release/1.2'] })
  expect((await install({ version: 'latest' })).error).toMatchObject({ code: 'NAMESPACE_REQUIRED' })
  expect(installed()).toEqual([])
})

it('publishes the version that is the latest now', async () => {
  const { projectDir } = await setUp({ ...releases })
  const pin = (version: string) => InstallPackage.installable.pin!({ version, security_type: 'FULL' }, projectDir, noopLogger)
  expect(await pin('latest')).toEqual({ version: ids.release, version_number: '1.2', security_type: 'FULL' })
  expect(await pin('latest_beta')).toEqual({ version: ids.beta, version_number: '1.3 (Beta 1)', security_type: 'FULL' })
  expect(await pin(ids.beta)).toMatchObject({ version: ids.beta })
})

const built = (context: string, id: string) => [{ context, state: 'success', description: `Built. version_id: ${id}` }]
const packageOf = (number: number) => `04t00000000000${number}AAA`

it('finds the test package of the matching branch, then of earlier releases, then of the default branch', async () => {
  const { answers, projectDir } = await setUp({
    ...releases, 'GET contents/nimba.yml': { content: Buffer.from('project: { git: { prefix_feature: f/, 2gp_context: Ours } }').toString('base64') },
    'GET commits/f/232__x': { sha: 'x', parents: [{ sha: 'y' }] }, 'GET commits/y': { sha: 'y', parents: [] },
    'GET commits/f/231': { sha: 'z', parents: [] }, 'GET commits/HEAD': { sha: 'h', parents: [] },
    'GET commits/x/statuses': [], 'GET commits/y/statuses': built('Ours', packageOf(5)), 'GET commits/z/statuses': built('Ours', packageOf(6)), 'GET commits/h/statuses': built('Ours', packageOf(7)),
  })
  const repository = await originRepository(projectDir)
  const find = async (resolution: Partial<Resolution> = {}) =>
    (await resolveRelease(repository, undefined, { strategy: 'commit_status', branch: 'feature/232__x', prefix: 'feature/', ...resolution })).versionId
  expect(await find()).toBe(packageOf(5))
  answers['GET commits/y/statuses'] = built('Another build', packageOf(5))
  expect(await find()).toBe(packageOf(6))
  expect(await find({ branch: 'main' })).toBe(packageOf(7))
  answers['GET commits/h/statuses'] = []
  expect(await find({ branch: 'main' })).toBe(ids.beta)
  await expect(find({ strategy: 'unlocked' })).rejects.toMatchObject({ code: 'PACKAGE_NOT_FOUND' })
  await expect(find({ prefix: undefined })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('lets a project put together its own strategy from every way to find a version', async () => {
  const branches = Object.fromEntries(['feature/232__x', 'feature/232', 'feature/231', 'feature/230', 'HEAD'].flatMap((ref, index) => [
    [`GET commits/${ref}`, { sha: ref, parents: [] }],
    [`GET commits/${ref}/statuses`, [...built('Build Feature Test Package', packageOf(index)), ...ref === 'feature/231' ? [] : built('Build Unlocked Test Package', `04t00000000001${index}AAA`)]],
  ]))
  const { projectDir } = await setUp({ ...releases, ...branches })
  const repository = await originRepository(projectDir)
  const find = async (resolvers: string[], { tag, ...resolution }: Partial<Resolution> & { tag?: string } = {}) => {
    const { versionId, commit } = await resolveRelease(repository, tag, {
      strategy: 'staging', resolutions: { staging: 'ours', resolution_strategies: { ours: resolvers } }, branch: 'feature/232__x', prefix: 'feature/', ...resolution })
    return versionId ?? commit
  }
  const found = Object.fromEntries(await Promise.all([
    'latest_release', 'latest_beta', 'unmanaged',
    ...['commit_status', 'unlocked'].flatMap(kind => ['exact_branch', 'release_branch', 'previous_release_branch', 'default_branch'].map(where => `${kind}_${where}`)),
  ].map(async resolver => [resolver, await find([resolver])])))
  expect(found).toEqual({
    latest_release: ids.release, latest_beta: ids.beta, unmanaged: 'HEAD',
    commit_status_exact_branch: packageOf(0), commit_status_release_branch: packageOf(1), commit_status_previous_release_branch: packageOf(2), commit_status_default_branch: packageOf(4),
    unlocked_exact_branch: '04t000000000010AAA', unlocked_release_branch: '04t000000000011AAA', unlocked_previous_release_branch: '04t000000000013AAA', unlocked_default_branch: '04t000000000014AAA',
  })
  // The order decides, and a tag counts only where the strategy looks at it.
  expect(await find(['tag', 'unmanaged'], { tag: 'beta/1.3-Beta_1' })).toBe(ids.beta)
  expect(await find(['tag', 'unmanaged'])).toBe('HEAD')
  expect(await find(['latest_release', 'tag'], { tag: 'beta/1.3-Beta_1' })).toBe(ids.release)
  await expect(find(['commit_status_release_branch'], { branch: 'feature/x' })).rejects.toMatchObject({ code: 'PACKAGE_NOT_FOUND' })
  await expect(find(['newest'])).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
  await expect(find([], { strategy: 'nothing' })).rejects.toMatchObject({ code: 'INVALID_OPTIONS', message: expect.stringContaining('staging') })
})

it('stops reading releases at the first page that holds the newest', async () => {
  const release = (number: number, prerelease: boolean) => ({ tag_name: `${prerelease ? 'beta' : 'release'}/${number}`, draft: false, prerelease, published_at: new Date(number * 1000).toISOString() })
  // The newest first, as GitHub lists them. The only two production releases are on the first and the second page.
  const all = Array.from({ length: 250 }, (_, index) => release(250 - index, index !== 50 && index !== 150))
  let pages = 0
  const { projectDir } = await setUp({ 'GET releases': () => { pages++; return all } })
  const repository = await originRepository(projectDir)
  expect((await newestRelease(repository))?.tag_name).toBe('beta/250')
  expect(pages).toBe(1)
  expect((await previousProductionRelease(repository))?.tag_name).toBe('release/100')
  expect(pages).toBe(3)
})
