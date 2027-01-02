import { link, mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { sourceFiles } from '../src/grounding/files.js'
import { hide } from '../src/services/redact.js'

let sandbox: string
let root: string
const supported = (path: string) => path.endsWith('.cls')
async function write(path: string, value: string | Buffer) {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, value)
}
async function project(...packageDirectories: { path: string; package?: string }[]) {
  await write('sfdx-project.json', '\uFEFF' + JSON.stringify({ packageDirectories }))
}

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'metadata-files-'))
  root = join(sandbox, 'project')
  await mkdir(join(root, 'app'), { recursive: true })
  await project({ path: 'app' })
})
afterEach(async () => { await rm(sandbox, { recursive: true, force: true }) })

it('reads each package once with project-relative keys, nested ownership and directory fallbacks', async () => {
  await project({ path: './app/', package: 'Volunteer Desk' }, { path: 'app\\more' }, { path: 'shared' })
  await write('app/Desk.cls', '\uFEFFdesk')
  await write('app/more/Extra.cls', 'extra')
  await write('shared/Shared.cls', 'shared')
  await write('app/unrelated.txt', Buffer.from([255]))
  await write('outside.cls', 'unrelated')
  const seen: string[] = []
  const { files, packages } = await sourceFiles(root, path => {
    seen.push(path)
    return supported(path)
  })
  expect(Object.fromEntries(files)).toEqual({ 'app/Desk.cls': 'desk', 'app/more/Extra.cls': 'extra', 'shared/Shared.cls': 'shared' })
  expect(Object.fromEntries(packages)).toEqual({ 'app/Desk.cls': 'Volunteer Desk', 'app/more/Extra.cls': 'app/more', 'shared/Shared.cls': 'shared' })
  expect(seen.filter(path => path.endsWith('Extra.cls'))).toHaveLength(1)
})

it('applies project ignore rules, including negations and whole folders, before reading source', async () => {
  await write('.forceignore', 'app/**/Ignored*.cls\n!app/classes/IgnoredKeep.cls\n/app/skip/\n')
  await write('app/skip/Broken.cls', Buffer.from([255]))
  await write('app/classes/IgnoredOther.cls', Buffer.from([255]))
  await write('app/classes/IgnoredKeep.cls', 'kept')
  expect([...(await sourceFiles(root, supported)).files]).toEqual([['app/classes/IgnoredKeep.cls', 'kept']])
  await write('.forceignore', '')
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_SCAN_FAILED' })
})

it('excludes hidden files, credentials, private keys, generated dependencies and hard links', async () => {
  await project({ path: '.' })
  for (const path of ['.git/config', '.sf/orgs/example', 'app/.hidden.cls', 'nested/node_modules/foo.cls',
    'app/authProviders/example.xml', 'app/namedCredentials/example.xml', 'app/secrets/secret.cls', 'app/key.pem', 'app/credentials.json']) {
    await write(path, 'private')
  }
  await write('app/Unsafe.cls', "String secret = 'should-not-be-read';")
  await write('app/Unsafe.xml', '<password>confidential</password>')
  await write('app/Session.cls', 'force://example')
  await write('app/Private.cls', '-----BEGIN PRIVATE KEY-----')
  await writeFile(join(sandbox, 'unrelated'), 'private')
  await link(join(sandbox, 'unrelated'), join(root, 'app/Linked.cls'))
  await write('app/Safe.cls', 'safe')
  const { files, packages } = await sourceFiles(root, () => true)
  expect([...files]).toEqual([['app/Safe.cls', 'safe']])
  expect([...packages]).toEqual([['app/Safe.cls', '.']])
})

it('skips linked subtrees and refuses a package beneath a directory link', async () => {
  await mkdir(join(sandbox, 'outside', 'classes'), { recursive: true })
  await writeFile(join(sandbox, 'outside', 'classes', 'Elsewhere.cls'), 'outside')
  await symlink(join(sandbox, 'outside'), join(root, 'app', 'alias'), 'junction')
  expect((await sourceFiles(root, supported)).files.size).toBe(0)
  await project({ path: 'app/alias/classes' })
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_PROJECT' })
})

it('fails closed on linked project settings', async () => {
  await writeFile(join(sandbox, 'rules'), 'app/')
  await link(join(sandbox, 'rules'), join(root, '.forceignore'))
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_PROJECT' })
})

it('rejects absolute paths, parent traversal, private folders, ambiguous paths and duplicate package roots', async () => {
  for (const path of ['../outside', 'app\\..\\outside', '/tmp', 'C:project', '\\\\host\\share', '.git', 'app/.hidden', 'app/node_modules', 'app//foo']) {
    await project({ path })
    await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_PROJECT' })
  }
  await project({ path: 'app' }, { path: './app/' })
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_PROJECT' })
})

it('never returns a partial scan when a package is missing or a file exceeds the size bound', async () => {
  await write('app/Small.cls', 'small')
  await project({ path: 'app' }, { path: 'missing' })
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_SCAN_FAILED' })
  await project({ path: 'app' })
  await write('app/Large.cls', Buffer.alloc(4 * 1024 * 1024 + 1))
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_SCAN_LIMIT' })
})

it('checks cancellation before reading the project and while walking a package', async () => {
  const controller = new AbortController()
  await write('app/File.cls', 'content')
  await expect(sourceFiles(root, () => {
    controller.abort()
    return true
  }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(sourceFiles('missing', supported, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

it('returns sorted snapshots that track additions, same-size edits, deletions and changed package ownership', async () => {
  await write('app/z/Z.cls', 'remove')
  await write('app/A.cls', 'before')
  await write('app/b/B.cls', 'stable')
  const fixed = new Date('2024-03-01T00:00:00Z')
  await utimes(join(root, 'app/A.cls'), fixed, fixed)
  const first = await sourceFiles(root, supported)
  expect([...first.files.keys()]).toEqual(['app/A.cls', 'app/b/B.cls', 'app/z/Z.cls'])
  first.files.set('app/b/B.cls', 'tampered')
  first.packages.clear()
  await project({ path: 'app', package: 'Renamed' })
  await unlink(join(root, 'app/z/Z.cls'))
  await write('app/A.cls', 'edited')
  await utimes(join(root, 'app/A.cls'), fixed, fixed)
  await write('app/C.cls', 'created')
  const second = await sourceFiles(root, supported)
  expect([...second.files]).toEqual([['app/A.cls', 'edited'], ['app/C.cls', 'created'], ['app/b/B.cls', 'stable']])
  expect([...second.packages.keys()]).toEqual([...second.files.keys()])
  expect([...second.packages.values()]).toEqual(['Renamed', 'Renamed', 'Renamed'])
})

it('rechecks ignore rules, hard links and redaction on every scan', async () => {
  const secret = 'sensitive-value-known-after-the-initial-read'
  await write('app/Unsafe.cls', secret)
  await write('app/Linked.cls', 'original')
  await write('app/Filtered.cls', 'filtered')
  expect((await sourceFiles(root, supported)).files.size).toBe(3)
  hide(secret)
  await link(join(root, 'app/Linked.cls'), join(sandbox, 'duplicate'))
  await write('.forceignore', '**/Filtered.cls\n')
  const next = await sourceFiles(root, supported)
  expect(next.files.size).toBe(0)
  expect(next.packages.size).toBe(0)
  await unlink(join(root, '.forceignore'))
  expect([...(await sourceFiles(root, supported)).files]).toEqual([['app/Filtered.cls', 'filtered']])
})

it('rejects a package link that replaces a previously valid package after a scan', async () => {
  await write('app/Desk.cls', 'desk')
  expect((await sourceFiles(root, supported)).files.size).toBe(1)
  await unlink(join(root, 'app/Desk.cls'))
  await rm(join(root, 'app'), { recursive: true })
  await mkdir(join(sandbox, 'external'))
  await writeFile(join(sandbox, 'external', 'Desk.cls'), 'other')
  await symlink(join(sandbox, 'external'), join(root, 'app'), 'junction')
  await expect(sourceFiles(root, supported)).rejects.toMatchObject({ code: 'METADATA_PROJECT' })
})
