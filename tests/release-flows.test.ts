import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
// Nimba loads this library when it first needs it, which is slow on a busy machine and not what a test here measures.
import '@salesforce/core/project'
import { afterEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import { Org } from '../src/salesforce/org.js'
import { gitHubProject, released, type Answers } from './github.js'
import { localOrg, records } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closing.splice(0)) await close()
})
const needing = '04t000000000004AAA'
const ids = { ancestor: '04t000000000001AAA', built: '04t000000000002AAA', needed: '04t000000000003AAA' }

/** A project on GitHub that runs its flows against a local Dev Hub, which builds what it is asked to. */
async function setUp(answers: Answers = {}) {
  const github = await gitHubProject(answers)
  closing.push(github.close)
  await mkdir(join(github.projectDir, 'src'))
  await github.write('src/package.xml', '<Package><types><members>*</members><name>ApexClass</name></types><version>64.0</version></Package>')
  await github.write('sfdx-project.json', '{"packageDirectories":[{"path":"src","default":true}],"sourceApiVersion":"64.0"}')
  await github.write('nimba.yml', `project: { package: { name: App, namespace: app },dependencies: [{ version_id: ${ids.needed} }] }`)
  const hub = await localOrg(({ soql }) => {
    if (soql?.includes('FROM Package2VersionCreateRequest')) return records({ Status: 'Success', Package2VersionId: '05i' })
    if (soql?.includes('FROM Package2Version')) return records({ Id: '05i', SubscriberPackageVersionId: ids.built, MajorVersion: 1, MinorVersion: 3, PatchVersion: 0, BuildNumber: 1, IsReleased: false })
    if (soql?.includes('FROM SubscriberPackageVersion')) return records({ Dependencies: soql.includes(needing) ? { ids: [{ subscriberPackageVersionId: ids.needed }] } : null })
    if (soql?.includes('FROM PackageInstallRequest')) return records({ Status: 'SUCCESS' })
    return soql ? records() : { id: 'new', success: true, errors: [] }
  })
  closing.push(hub.close)
  vi.spyOn(Org, 'connect').mockResolvedValue(hub.org)
  const project = await Project.load(github.projectDir)
  return { ...github, hub, run: (flow: string) => project.runFlow(flow, {}, { org: 'hub', confirm: async () => true }) }
}
const failure = (result: Awaited<ReturnType<Project['runFlow']>>) => result.steps.map(step => step.result?.error?.message).filter(Boolean).join('\n') || result.error?.message

function acceptRelease(answers: Answers, commit: string, tag: string) {
  answers[`GET commits/${commit}`] = { sha: commit }
  answers['POST git/tags'] = (body: { message: string }) => {
    answers['POST git/refs'] = () => {
      const { [`GET releases/tags/${tag}`]: _unpublished, ...tagged } = released(tag, '', { commit, message: body.message })
      return Object.assign(answers, tagged)
    }
    return { sha: 'new tag' }
  }
  answers['POST releases'] = () => answers[`GET releases/tags/${tag}`] = { id: 7, html_url: 'https://example.com/r', body: null }
}

it.each(['release_2gp_beta', 'release_unlocked_beta'])('%s builds a version, releases it with its notes, and merges the default branch into the feature branches', async flow => {
  const production = released('release/1.2.0.4', 'Winter', { message: `version_id: ${ids.ancestor}\n\npackage_type: 2GP` })
  const { answers, writes, commit, run } = await setUp({
    ...production, 'GET releases/latest': production['GET releases/tags/release/1.2.0.4'], 'GET ': { has_issues: true, default_branch: 'main' },
    'PATCH releases/7': {}, 'POST merges': {},
    'GET tags': [{ name: 'release/1.2.0.4' }], 'GET branches': [{ name: 'main' }, { name: 'feature/a' }],
    'GET pulls?state=closed&base=main&direction=asc': [{
      number: 3, title: 'T', body: '# Changes\nFaster', merged_at: '2026-02-02T00:00:00Z', merge_commit_sha: 'm', html_url: 'https://example.com/3', head: { ref: 'x' }, base: { ref: 'main' }, labels: [] }],
    [`GET git/commits/${'c'.repeat(40)}`]: { committer: { date: '2026-02-01T00:00:00Z' } },
  })
  acceptRelease(answers, commit, 'beta/1.3.0.1')
  answers[`GET git/commits/${commit}`] = { committer: { date: '2026-03-01T00:00:00Z' } }
  answers[`GET compare/feature/a...${commit}`] = { files: [{}] }
  const result = await run(flow)
  expect(failure(result)).toBeUndefined()
  expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual(['POST git/tags', 'POST git/refs', 'POST releases', 'PATCH releases/7', 'POST merges'])
  expect(writes[0]!.body.message).toContain(`version_id: ${ids.built}\n\npackage_type: 2GP\n\ndependencies: [\n    {\n        "version_id": "${ids.needed}"`)
  expect(writes[3]!.body.body).toMatch(/Faster \[\[PR3\][^]*p0=04t000000000002AAA/)
})

it('release_unlocked_production promotes the beta and tags the same version on GitHub', async () => {
  const beta = released('beta/1.3.0.1', '1.3.0.1', { message: `version_id: ${ids.built}\n\npackage_type: 2GP` })
  const { answers, writes, commit, hub, run } = await setUp({
    ...beta, 'GET releases': [beta['GET releases/tags/beta/1.3.0.1']],
    'GET ': { has_issues: true, default_branch: 'main' }, 'GET tags': [],
    'GET pulls?state=closed&base=main&direction=asc': [], 'PATCH releases/7': {},
  })
  answers[`GET git/commits/${commit}`] = { committer: { date: '2026-03-01T00:00:00Z' } }
  acceptRelease(answers, commit, 'release/1.3.0.1')
  expect(failure(await run('release_unlocked_production'))).toBeUndefined()
  expect(hub.received.some(({ method, body }) => method === 'PATCH' && body?.IsReleased)).toBe(true)
  expect(writes.find(({ path }) => path === 'git/tags')?.body).toMatchObject({
    tag: 'release/1.3.0.1', message: expect.stringContaining(`version_id: ${ids.built}`),
  })
  expect(writes.find(({ path }) => path === 'releases')?.body.tag_name).toBe('release/1.3.0.1')
})

it('build_unlocked_test_package builds an org-dependent version, and promotes it', async () => {
  const { hub, run } = await setUp()
  expect(failure(await run('build_unlocked_test_package'))).toBeUndefined()
  const written = hub.received.filter(({ soql }) => !soql)
  expect(written.map(({ method, body }) => ({ method, ...body }))).toMatchObject([
    { Name: 'App Unlocked Feature Test', ContainerOptions: 'Unlocked', IsOrgDependent: true }, { method: 'POST' }, { method: 'PATCH', IsReleased: true }])
})

it('github_package_data finds the version in the last status of the commit, and what it needs', async () => {
  const { answers, commit, projectDir, hub } = await setUp()
  const status = (state: string, description: string) => ({ context: 'Build Feature Test Package', state, description })
  const project = await Project.load(projectDir)
  const run = () => project.runTask('github_package_data', { context: 'Build Feature Test Package' }, { org: 'hub' })
  answers[`GET commits/${commit}`] = { sha: commit }
  answers[`GET commits/${commit}/statuses`] = [{ context: 'Other', state: 'success', description: `version_id: ${ids.needed}` }, status('success', `version_id: ${ids.built}`), status('failure', '')]
  expect(await run()).toMatchObject({ success: true, data: { version_id: ids.built, dependencies: [] } })
  answers[`GET commits/${commit}/statuses`] = [status('failure', ''), status('success', `version_id: ${ids.built}`)]
  expect((await run()).error).toMatchObject({ code: 'PACKAGE_NOT_FOUND' })
  expect(hub.received).toHaveLength(1)
})

it('install_2gp_commit installs what the build recorded for the commit, after the versions it needs', async () => {
  const { answers, commit, hub, run } = await setUp()
  answers[`GET commits/${commit}`] = { sha: commit }
  answers[`GET commits/${commit}/statuses`] = [{ context: 'Build Feature Test Package', state: 'success', description: `version_id: ${needing}` }]
  expect(failure(await run('install_2gp_commit'))).toBeUndefined()
  expect(hub.received.flatMap(({ body }) => body?.SubscriberPackageVersionKey ?? [])).toEqual([ids.needed, needing])
})
