import JSZip from 'jszip'
import { afterEach, expect, it, vi } from 'vitest'
import { standardProject } from '../src/import/index.js'
import { Project } from '../src/project.js'
import { CreateRelease } from '../src/tasks/create-release.js'
import { ReleaseNotes } from '../src/tasks/release-notes.js'
import { gitHubProject, released, type Answers } from './github.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const versionId = '04t000000000001AAA'

async function setUp(answers: Answers = {}) {
  const project = await gitHubProject(answers)
  closing.push(project.close)
  return { ...project, context: { projectDir: project.projectDir } as never }
}

const release = { version: '1.2 (Beta 3)', version_id: versionId, package_type: '1GP' as const, tag_prefix: 'beta/', prefix_beta: 'beta/' }
const tag = 'beta/1.2-Beta_3'

/** A repository that keeps the tag and the release it is given. `outages` is how many releases it fails to store first. */
async function repository({ outages = 0 } = {}) {
  const project = await setUp()
  const { answers, commit } = project
  let message = ''
  answers[`GET commits/${commit}`] = { sha: commit }
  answers['POST git/tags'] = (body: { message: string }) => { message = body.message; return { sha: 'tag' } }
  answers['POST git/refs'] = () => {
    const { [`GET releases/tags/${tag}`]: _unpublished, ...tagged } = released(tag, '', { commit, message })
    return Object.assign(answers, tagged)
  }
  answers['POST releases'] = () => outages-- > 0 ? 500 : answers[`GET releases/tags/${tag}`] = { html_url: 'https://example.com/r' }
  return project
}

it('creates a tag that records the version, and a pre-release for a beta', async () => {
  const { context, writes, commit } = await repository()
  const dependencies = [{ version_id: '04t000000000002AAA' }]
  const result = await new CreateRelease(context, { ...release, dependencies }).run()
  expect(result).toMatchObject({ success: true, data: { tag_name: tag, name: '1.2 (Beta 3)', dependencies } })
  expect(writes).toEqual([
    { method: 'POST', path: 'git/tags', body: { tag, object: commit, type: 'commit',
      message: `Release of version 1.2 (Beta 3)\n\nversion_id: ${versionId}\n\npackage_type: 1GP\n\ndependencies: [\n    {\n        "version_id": "04t000000000002AAA"\n    }\n]` } },
    { method: 'POST', path: 'git/refs', body: { ref: `refs/tags/${tag}`, sha: 'tag' } },
    { method: 'POST', path: 'releases', body: { tag_name: tag, name: '1.2 (Beta 3)', prerelease: true } },
  ])
})

it('records the dependencies of the project with their exact versions, unless a step names others', async () => {
  const { context, writes, answers, url, write, projectDir } = await repository()
  const [released1, head] = ['04t000000000003AAA', 'd'.repeat(40)]
  const zip = new JSZip()
  zip.file('o-app-1/nimba.yml', 'project: { package: { name: App, namespace: app } }')
  zip.file('o-app-1/unpackaged/pre/first/package.xml', '<Package/>')
  const archive = await zip.generateAsync({ type: 'nodebuffer' })
  Object.assign(answers, released('beta/3.0', '3.0', { commit: head, message: `version_id: ${released1}\npackage_type: 2GP` }), { [`GET zipball/${head}`]: archive })
  answers['GET releases'] = [{ tag_name: 'beta/3.0', name: '3.0', draft: false, published_at: '2026-01-01T00:00:00Z' }]
  await write('nimba.yml', `
project: { dependencies: [{ github: '${url}' }, { namespace: npsp, version: '3.1' }] }
tasks: { github_release: { options: { resolution_strategy: include_beta } } }`)
  const project = await Project.load(projectDir)
  const { prefix_beta: _, ...options } = release
  const exact = [
    { github: url, ref: head, subfolder: 'unpackaged/pre/first', unmanaged: true },
    { version_id: released1, version_number: '3.0', package_name: 'App' },
    { namespace: 'npsp', version: '3.1' },
  ]
  const result = await project.runTask('github_release', options)
  expect(result.error).toBeUndefined()
  expect(result.data).toMatchObject({ dependencies: exact })
  expect(JSON.parse(/dependencies: (.*)$/s.exec(writes[0]!.body.message)![1]!)).toEqual(exact)
  // Each entry means the same version when it is read again.
  expect((await new CreateRelease(context, { ...release, dependencies: exact }).run()).data).toMatchObject({ dependencies: exact })
})

it('goes on from the tag when it runs again after an outage, and never creates a second release', async () => {
  const { context, writes } = await repository({ outages: 1 })
  const run = () => new CreateRelease(context, release).run()
  expect((await run()).error).toMatchObject({ code: 'GITHUB_FAILED' })
  expect((await run()).success).toBe(true)
  expect((await run()).success).toBe(true)
  expect(writes.map(({ path }) => path)).toEqual(['git/tags', 'git/refs', 'releases', 'releases'])
})

it('writes nothing for a tag that marks another version, or for a commit that is not on GitHub', async () => {
  const { context, writes, answers, commit } = await repository()
  Object.assign(answers, released(tag, '1.2 (Beta 3)', { commit, message: 'version_id: 04t000000000009AAA' }))
  expect((await new CreateRelease(context, release).run()).error).toMatchObject({ code: 'RELEASE_EXISTS' })
  expect((await new CreateRelease(context, { ...release, commit: 'a'.repeat(40) }).run()).error).toMatchObject({ code: 'COMMIT_NOT_FOUND' })
  expect(writes).toEqual([])
})

const pull = (number: number, body: string | null, merged_at: string | null, sha = `merge ${number}`) => ({
  number, title: `Change ${number}`, body, merged_at, merge_commit_sha: sha, html_url: `https://example.com/${number}`,
  head: { ref: `feature/${number}` }, base: { ref: 'main' }, labels: [],
})
const [first, last, now] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)]
const { git } = standardProject as { git: { release_notes: { parsers: never } } }
const settings = { default_branch: 'main', prefix_beta: 'beta/', prefix_release: 'release/', parsers: git.release_notes.parsers }
const pulls = 'GET pulls?state=closed&base=main&direction=asc'
const history = (): Answers => ({
  ...released('release/1.1', '1.1', { commit: last }), ...released('release/1.0', '1.0', { commit: first }), ...released(tag, '1.2 (Beta 3)', { commit: now }),
  'GET tags': ['release/1.0', 'release/1.1', 'release/1.2', 'beta/1.1-Beta_9', 'release/old', tag].map(name => ({ name })),
  [`GET git/commits/${last}`]: { committer: { date: '2026-02-01T00:00:00Z' } },
  [`GET git/commits/${now}`]: { committer: { date: '2026-03-01T00:00:00Z' } },
  'GET ': { has_issues: true, default_branch: 'main' },
  [pulls]: [
    pull(1, '# Changes\nToo early', '2026-01-31T00:00:00Z'), pull(2, '# Changes\nIn the last release', '2026-02-01T00:00:01Z', last),
    pull(3, 'For reviewers\r\n# changes\r\nFaster\r\n## Data\r\nNew field\r\n# Issues Closed\r\nFixes #7 and closes [#5]', '2026-02-10T00:00:00Z'),
    pull(4, '# Changes\nNever merged', null), pull(5, null, '2026-02-11T00:00:00Z'),
    pull(6, '# Changes\nThe release itself', '2026-03-01T00:00:01Z', now), pull(8, '# Changes\nToo late', '2026-03-02T00:00:00Z'),
  ],
  'GET issues/5': { title: 'Five' }, 'GET issues/7': { title: 'Seven' },
  'GET issues/5/comments': [{ body: 'Included in beta release 1.2 (Beta 1)' }], 'GET issues/7/comments': [{ body: 'Included in production release 1.0' }],
  'PATCH releases/7': {}, 'POST issues/7/comments': {},
})

it('writes the notes of what was merged since the last production release, and tells the open issues', async () => {
  const { context, writes, answers } = await setUp(history())
  const options = { ...settings, tag, link_pr: true, publish: true, include_empty: true, version_id: versionId }
  expect((await new ReleaseNotes(context, options).run()).error).toBeUndefined()
  const body = [
    '# Changes', '', 'Faster [[PR3](https://example.com/3)]', 'The release itself [[PR6](https://example.com/6)]', '', '## Data', '', 'New field [[PR3](https://example.com/3)]', '',
    '# Issues Closed', '', '#5: Five [[PR3](https://example.com/3)]', '#7: Seven [[PR3](https://example.com/3)]', '',
    '# Installation Info', '', 'Sandbox & Scratch Orgs:', `https://test.salesforce.com/packaging/installPackage.apexp?p0=${versionId}`, '',
    'Production & Developer Edition Orgs:', `https://login.salesforce.com/packaging/installPackage.apexp?p0=${versionId}`, '',
    '# Pull requests with no release notes', '', '* Change 5 [[PR5](https://example.com/5)]',
  ].join('\r\n')
  expect(writes).toEqual([
    { method: 'PATCH', path: 'releases/7', body: { body } },
    { method: 'POST', path: 'issues/7/comments', body: { body: 'Included in beta release 1.2 (Beta 3)' } },
  ])

  // Running again keeps what a person added, and changes nothing else.
  const edited = `Thank you all.\r\n\r\n${body}\r\n\r\n# Known problems\r\n\r\nNone.`
  answers[`GET releases/tags/${tag}`] = { ...answers[`GET releases/tags/${tag}`] as object, body: edited }
  await new ReleaseNotes(context, options).run()
  expect(writes.filter(({ method }) => method === 'PATCH').at(-1)!.body).toEqual({ body: edited })
})

it('only logs the notes unless told to publish', async () => {
  const { context, writes } = await setUp(history())
  const logged = vi.fn()
  const logger = { info: logged, warn: logged, error: logged, debug: logged, child: () => logger }
  expect((await new ReleaseNotes({ ...context as object, logger } as never, { ...settings, tag, last_tag: 'release/1.1' }).run()).success).toBe(true)
  expect(writes).toEqual([])
  expect(JSON.stringify(logged.mock.calls)).toContain('Faster')
})
