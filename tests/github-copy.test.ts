import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import JSZip from 'jszip'
import { afterEach, expect, it } from 'vitest'
import { CloneTag } from '../src/tasks/clone-tag.js'
import { CopySubtree } from '../src/tasks/copy-subtree.js'
import { gitHubProject, released, type Answers } from './github.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const blob = (content: string | Buffer) => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex')
const [commit, picture] = ['c'.repeat(40), Buffer.from([0xff, 0xd8, 0x00])]
const versionId = '04t000000000001AAA'

/** A second repository, x/public, with a branch that holds `files`. It keeps the commits and tags it is given. */
async function publicRepository(files: Record<string, string>, { outages = 0, truncated = false } = {}) {
  const writes: { path: string; body: any }[] = []
  let [head, tags] = ['first', {} as Record<string, { sha: string; message: string }>]
  const tree = Object.entries(files).map(([path, content]) => ({ path, type: 'blob', mode: path.endsWith('.sh') ? '100755' : '100644', sha: blob(content) }))
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const path = decodeURIComponent(request.url!).replace('/api/v3/repos/x/public/', '')
    const body = text && JSON.parse(text)
    const send = (answer: unknown, status = answer ? 200 : 404) => response.writeHead(status).end(JSON.stringify(answer ?? { message: 'No.' }))
    if (request.method !== 'GET') writes.push({ path, body })
    if (path === 'git/ref/heads/main') return send({ object: { sha: head } })
    if (path === `git/commits/${head}`) return send({ tree: { sha: 'tree' } })
    if (path === 'git/trees/tree?recursive=1') return send({ tree: [{ path: 'docs', type: 'tree' }, ...head === 'first' ? tree : newTree], truncated })
    if (path === 'git/refs/heads/main') head = body.sha
    if (path === 'git/tags') tags.pending = { sha: body.object, message: body.message }
    if (path === 'git/refs') tags = { [body.ref.replace('refs/tags/', '')]: tags.pending! }
    const tag = tags[path.replace('git/ref/tags/', '')]
    if (path.startsWith('git/ref/tags/')) return send(tag && { object: { sha: 'tag', type: 'tag' } })
    if (path === 'git/tags/tag') { const [found] = Object.values(tags); return send({ object: { sha: found!.sha, type: 'commit' }, message: found!.message }) }
    if (path === 'releases' && outages-- > 0) return send({ message: 'Down.' }, 500)
    if (request.method === 'GET') return send(undefined)
    send({ sha: { 'git/blobs': 'blob', 'git/trees': 'tree', 'git/commits': 'second', 'git/tags': 'tag' }[path], html_url: 'https://example.com/r' })
  })
  let newTree: object[] = []
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  closing.push(() => new Promise(done => { server.closeAllConnections(); server.close(done) }))
  return { writes, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x/public`, holds: (entries: Record<string, string | Buffer>) => {
    newTree = Object.entries(entries).map(([path, content]) => ({ path, type: 'blob', mode: '100644', sha: blob(content) }))
  } }
}

/** This project's repository, with the release 1.2 and a branch named topic that both hold `files`. */
async function project(files: Record<string, string | Buffer>, answers: Answers = {}) {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(files)) zip.file(`o-app-1/${name}`, content)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const server = await gitHubProject({ ...released('release/1.2', '1.2', { commit, message: `Notes\n\nversion_id: ${versionId}` }), ...answers })
  closing.push(server.close)
  server.answers['GET zipball/refs/tags/release/1.2'] = bytes
  server.answers['GET zipball/topic'] = bytes
  return { ...server, copy: (options: object) => new CopySubtree({ projectDir: server.projectDir } as never, {
    branch: 'main', prefix_beta: 'beta/', prefix_release: 'release/', ...options,
  } as never).run() }
}

const source = { 'docs/a.md': 'new', 'docs/same.md': 'same', 'docs/run.sh': 'v2', 'docs/.hidden': 'x', 'docs/pic.jpg': picture, 'docsother/b.md': 'no', 'src/secret.cls': 'no', 'LICENSE': 'MIT' }

it('replaces the content of a branch with the chosen files, and publishes the release with the same tag', async () => {
  const target = await publicRepository({ 'manual/same.md': 'same', 'manual/run.sh': 'v1', 'old.md': 'old' })
  const { copy, answers } = await project(source)
  Object.assign(answers['GET releases/tags/release/1.2'] as object, { prerelease: false, body: 'Internal notes' })
  answers['GET releases/latest'] = answers['GET releases/tags/release/1.2']
  const result = await copy({ repo_url: target.url, tag_name: 'latest', include: ['docs', 'LICENSE'], renames: [{ local: 'docs/', target: 'manual/' }], create_release: true })
  expect(result.error).toBeUndefined()
  expect(target.writes).toEqual([
    { path: 'git/blobs', body: { content: picture.toString('base64'), encoding: 'base64' } },
    { path: 'git/trees', body: { base_tree: 'tree', tree: expect.any(Array) } },
    { path: 'git/commits', body: { message: 'Published content from ref tags/release/1.2\n\nTag release/1.2', tree: 'tree', parents: ['first'] } },
    { path: 'git/refs/heads/main', body: { sha: 'second' } },
    { path: 'git/tags', body: { tag: 'release/1.2', object: 'second', type: 'commit', message: `Notes\n\nversion_id: ${versionId}` } },
    { path: 'git/refs', body: { ref: 'refs/tags/release/1.2', sha: 'tag' } },
    { path: 'releases', body: { tag_name: 'release/1.2', name: '1.2', prerelease: false, body: '' } },
  ])
  const entries = target.writes[1]!.body.tree
  expect(entries).toHaveLength(5)
  expect(entries).toEqual(expect.arrayContaining([
    { path: 'old.md', mode: '100644', type: 'blob', sha: null }, { path: 'manual/run.sh', mode: '100755', type: 'blob', content: 'v2' },
    { path: 'manual/a.md', mode: '100644', type: 'blob', content: 'new' }, { path: 'manual/pic.jpg', mode: '100644', type: 'blob', sha: 'blob' },
    { path: 'LICENSE', mode: '100644', type: 'blob', content: 'MIT' },
  ]))
})

it('finishes a release that an outage stopped, without a second commit', async () => {
  const target = await publicRepository({}, { outages: 1 })
  const { copy } = await project({ 'docs/a.md': 'new' })
  target.holds({ 'docs/a.md': 'new' })
  const options = { repo_url: target.url, tag_name: 'release/1.2', include: 'docs/', create_release: true }
  expect((await copy(options)).error).toMatchObject({ code: 'RELEASE_INCOMPLETE', message: expect.stringContaining('commit second') })
  expect((await copy(options)).success).toBe(true)
  expect(target.writes.map(({ path }) => path)).toEqual(['git/trees', 'git/commits', 'git/refs/heads/main', 'git/tags', 'git/refs', 'releases', 'releases'])
  // The tag marks what was published, so new content cannot go out under it.
  target.holds({ 'docs/a.md': 'edited since' })
  expect((await copy(options)).error).toMatchObject({ code: 'RELEASE_EXISTS' })
  expect(target.writes).toHaveLength(7)
})

it('writes nothing in a dry run, for a branch or tag that is missing, when no file matches, or when GitHub leaves out files', async () => {
  const target = await publicRepository({ 'docs/a.md': 'old' })
  const { copy } = await project(source)
  const options = { repo_url: target.url, ref: 'topic', include: 'docs/' }
  expect((await copy({ ...options, dry_run: true })).success).toBe(true)
  expect((await copy({ ...options, branch: 'none' })).error).toMatchObject({ code: 'BRANCH_NOT_FOUND' })
  expect((await copy({ ...options, include: 'nothing/' })).error).toMatchObject({ code: 'PATH_NOT_FOUND' })
  expect((await copy({ ...options, create_release: true })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
  expect((await copy({ ...options, tag_name: 'release/9', create_release: true })).error).toMatchObject({ code: 'RELEASE_NOT_FOUND' })
  expect(target.writes).toEqual([])
  const large = await publicRepository({}, { truncated: true })
  expect((await copy({ ...options, repo_url: large.url })).error).toMatchObject({ code: 'REPOSITORY_TOO_LARGE' })
  expect(large.writes).toEqual([])
})

it('gives the commit of a tag a second tag, and refuses a name that marks another commit', async () => {
  const { answers, projectDir, writes } = await project({}, released('release/1.0', '1.0', { commit: 'd'.repeat(40) }))
  answers['POST git/tags'] = { sha: 'new' }
  answers['POST git/refs'] = () => answers['GET git/ref/tags/release/1.3'] = { object: { sha: commit, type: 'commit' } }
  const clone = (options: { src_tag: string; tag: string }) => new CloneTag({ projectDir } as never, options).run()
  expect((await clone({ src_tag: 'release/1.2', tag: 'release/1.3' })).success).toBe(true)
  expect((await clone({ src_tag: 'release/1.2', tag: 'release/1.3' })).success).toBe(true)
  expect(writes).toEqual([
    { method: 'POST', path: 'git/tags', body: { tag: 'release/1.3', message: 'Cloned from release/1.2', object: commit, type: 'commit' } },
    { method: 'POST', path: 'git/refs', body: { ref: 'refs/tags/release/1.3', sha: 'new' } },
  ])
  expect((await clone({ src_tag: 'release/1.2', tag: 'release/1.0' })).error).toMatchObject({ code: 'TAG_EXISTS' })
  expect((await clone({ src_tag: 'release/8', tag: 'release/9' })).error).toMatchObject({ code: 'TAG_NOT_FOUND' })
})
