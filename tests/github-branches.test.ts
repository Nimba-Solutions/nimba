import { afterEach, expect, it } from 'vitest'
import { standardProject } from '../src/import/index.js'
import { MergeBranch } from '../src/tasks/merge-branch.js'
import { ParentPullRequestNotes } from '../src/tasks/parent-pull-request-notes.js'
import { gitHubProject, type Answers } from './github.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const conflict = 409

/** A repository where every branch is behind, and merges end as `merges` says. */
async function branches(names: string[], merges: (branch: string) => unknown = () => ({}), branch = 'main') {
  const project = await gitHubProject({}, { branch })
  closing.push(project.close)
  const { answers, commit } = project
  answers[`GET commits/${commit}`] = { sha: commit, parents: [{}, {}] }
  answers['GET branches'] = names.map(name => ({ name }))
  for (const name of names) answers[`GET compare/${name}...${commit}`] = { files: [{}] }
  answers['POST merges'] = ({ base }: { base: string }) => merges(base)
  const merge = (options = {}) => new MergeBranch({ projectDir: project.projectDir } as never, { source_branch: 'HEAD', branch_prefix: 'feature/', ...options }).run()
  return { ...project, merge }
}
const all = ['main', 'feature/a', 'feature/a__b', 'feature/a__b__c', 'feature/230', 'feature/232', 'other']

it('merges the default branch into the feature branches, except children and later releases', async () => {
  const { merge, answers, commit, writes } = await branches(all)
  answers[`GET compare/feature/a...${commit}`] = { files: [] }
  expect((await merge()).data).toEqual({ merged: ['feature/230'], conflicts: [] })
  expect(writes).toEqual([{ method: 'POST', path: 'merges', body: { base: 'feature/230', head: commit } }])
  expect((await merge({ skip_future_releases: false })).data).toEqual({ merged: ['feature/230', 'feature/232'], conflicts: [] })
})

it('merges a feature branch into its own children, and the lowest release into the later ones when told to', async () => {
  const parent = await branches(all, undefined, 'feature/a')
  expect((await parent.merge()).data).toEqual({ merged: ['feature/a__b'], conflicts: [] })
  expect((await parent.merge({ source_branch: 'feature/230' })).data).toEqual({ merged: [], conflicts: [] })
  expect((await parent.merge({ source_branch: 'feature/230', update_future_releases: true })).data).toEqual({ merged: ['feature/232'], conflicts: [] })
})

it('opens one pull request for a conflict, and still merges the other branches', async () => {
  const { merge, answers, writes } = await branches(['main', 'feature/a', 'feature/b'], branch => branch === 'feature/a' ? conflict : {})
  const search = 'GET pulls?state=open&base=feature/a&head=o:main'
  answers[search] = []
  answers['POST pulls'] = { html_url: 'https://example.com/1' }
  expect(await merge()).toMatchObject({ success: true, data: { merged: ['feature/b'], conflicts: ['feature/a'] } })
  answers[search] = [{}]
  await merge()
  expect(writes.filter(({ path }) => path === 'pulls')).toMatchObject([{ body: { title: 'Merge main into feature/a', head: 'main', base: 'feature/a' } }])
})

const { git } = standardProject as { git: { release_notes: { parsers: never } } }
const pull = (number: number, body: string, base = 'feature/a', labels: string[] = []) => ({
  number, title: `Change ${number}`, body, merged_at: '2026-01-01T00:00:00Z', html_url: `https://example.com/${number}`,
  head: { ref: `feature/a__${number}` }, base: { ref: base }, labels: labels.map(name => ({ name })),
})

/** The parent branch feature/a, just after child 2 was merged into it. */
async function parent(labels: string[], body: string) {
  const project = await branches([], undefined, 'feature/a')
  const { answers, commit, projectDir } = project
  const extra: Answers = {
    'GET ': { default_branch: 'main' },
    'GET pulls?state=open&base=main&head=o:feature/a': [{ ...pull(9, body, 'main', labels), merged_at: null }],
    'GET pulls?state=closed&base=feature/a': [pull(1, 'Read me first\n# Changes\nOne'), pull(2, ''), { ...pull(3, '# Changes\nDropped'), merged_at: null }],
    [`GET commits/${commit}/pulls`]: [pull(2, '')], 'PATCH pulls/9': {},
  }
  Object.assign(answers, extra)
  const run = (options = {}) => new ParentPullRequestNotes({ projectDir } as never, { prefix_feature: 'feature/', parsers: git.release_notes.parsers, ...options }).run()
  return { ...project, run }
}

it('links a merged child from the parent pull request, once', async () => {
  const { run, writes, answers } = await parent([], 'Mine')
  expect((await run()).error).toBeUndefined()
  const body = 'Mine\r\n\r\n# Unaggregated Pull Requests\r\n* Change 2 [[PR2](https://example.com/2)]'
  expect(writes).toEqual([{ method: 'PATCH', path: 'pulls/9', body: { body } }])
  answers['GET pulls?state=open&base=main&head=o:feature/a'] = [pull(9, body, 'main')]
  await run()
  expect(writes).toHaveLength(1)
})

it('writes the parent again from all merged children when it has the label', async () => {
  const { run, writes } = await parent(['Build Change Notes'], 'Old')
  expect((await run()).error).toBeUndefined()
  expect(writes[0]!.body.body.split('\r\n')).toEqual([
    '# Changes', '', 'One [[PR1](https://example.com/1)]', '',
    '# Notes From Child PRs', '', 'Read me first [[PR1](https://example.com/1)]', '',
    '# Pull requests with no release notes', '', '* Change 2 [[PR2](https://example.com/2)]'])
})

it('leaves GitHub alone for a commit that merges nothing, and for a child branch, unless forced', async () => {
  const { run, writes, answers, commit } = await parent([], 'Mine')
  expect((await run({ branch_name: 'feature/a__b' })).success).toBe(true)
  answers[`GET commits/${commit}`] = { sha: commit, parents: [{}] }
  expect((await run()).success).toBe(true)
  expect(writes).toEqual([])
  await run({ force: true })
  expect(writes).toHaveLength(1)
})
