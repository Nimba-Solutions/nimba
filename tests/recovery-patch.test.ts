import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { applyEdits, assertHead, assertVisibleEdits, makePatch, modelExcerpts, readApexProject, readExcerpts } from '../src/recovery/patch.js'

const root = 'force-app/main/default/classes/'
const path = root + 'Contest.cls'
const other = root + 'Other.cls'
const original = 'public class Contest {\n  Integer x = 1;\n  Integer y = 2;\n}'
let source: string

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
}

function commit(files: Record<string, string>) {
  for (const [name, value] of Object.entries(files)) writeFileSync(join(source, name), value)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  return git('rev-parse', 'HEAD')
}

beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), 'nimba patch '))
  mkdirSync(join(source, root), { recursive: true })
  git('init', '-q', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false')
})
afterEach(() => rmSync(source, { recursive: true, force: true }))

it('shows the model nearby lines while preserving the original blob for verification', async () => {
  const text = ['// unrelated', ...Array<string>(20).fill('Integer i;'), '// unrelated'].join('\n')
  const head = commit({ [path]: text })
  const files = await readExcerpts(source, head, [{ path, line: 11 }])
  const [context] = modelExcerpts(files, [{ path, line: 11 }])
  expect(context).toMatchObject({ firstLine: 3, lastLine: 19, originalBlob: files[0]!.originalBlob })
  expect(context!.text).not.toContain('unrelated')
  const check = (firstLine: number, lastLine: number) => assertVisibleEdits([context!], { edits: [{ path, firstLine, lastLine }] })
  expect(() => check(3, 19)).not.toThrow()
  expect(() => check(2, 3)).toThrow()
  expect(() => check(19, 20)).toThrow()
  expect(files[0]!.text).toBe(text)
  expect(() => modelExcerpts(files, [{ path }])).toThrow()
  expect(() => modelExcerpts([{ ...files[0]!, text: 'x'.repeat(4097) }], [{ path, line: 1 }])).toThrow()
})

it('blocks sensitive Apex before it reaches a provider', async () => {
  for (const value of ['agent@example.invalid', '00D000000000001', '/home/person/src', 'C:\\Users\\person', 'sk-abcdefghijklmnop']) {
    const head = commit({ [path]: original + '\n// ' + value })
    await expect(readExcerpts(source, head, [{ path, line: 2 }])).rejects.toThrow()
  }
})

it.each(['\n', '\r\n'])('applies a complete patch with %j endings and an unterminated last line', async eol => {
  const text = original.replaceAll('\n', eol)
  const head = commit({ [path]: text, [other]: 'class Other {}' + eol })
  const excerpts = await readExcerpts(source, head, [{ path, line: 2 }, { path }, { path: other }])
  expect(excerpts).toHaveLength(2)
  const { originalBlob } = excerpts[0]!
  const candidate = { head, edits: [
    { path, originalBlob, firstLine: 2, lastLine: 2, replacement: '  Integer x = 4;\n  // new' },
    { path, originalBlob, firstLine: 3, lastLine: 3, replacement: '' },
    { path, originalBlob, firstLine: 4, lastLine: 4, replacement: '} // fin\n' },
    { path: other, originalBlob: excerpts[1]!.originalBlob, firstLine: 1, lastLine: 1, replacement: 'class Other { }' },
  ] }
  const files = applyEdits(excerpts, candidate, head)
  expect(files.get(path)).toBe(['public class Contest {', '  Integer x = 4;', '  // new', '} // fin'].join(eol))
  const patch = makePatch(head, excerpts, candidate)
  expect(git('status', '--porcelain')).toBe('')
  execFileSync('git', ['apply', '--index', '-'], { cwd: source, input: patch })
  for (const [name, content] of files) expect(readFileSync(join(source, name), 'utf8')).toBe(content)
})

it('reads the selected tree including test classes and ignores changes, replacement refs and filters', async () => {
  const test = '@isTest class Other {}'
  const head = commit({ [path]: original, [path + '-meta.xml']: '<ApexClass/>', [other]: test, [other + '-meta.xml']: '<ApexClass/>' })
  git('replace', git('rev-parse', 'HEAD:' + path), git('rev-parse', 'HEAD:' + other))
  git('config', 'filter.marker.smudge', 'exit 1')
  git('config', 'filter.marker.required', 'true')
  writeFileSync(join(source, '.gitattributes'), '*.cls filter=marker\n')
  writeFileSync(join(source, path), 'tampered')
  git('pack-refs', '--all')
  const files = await readApexProject(source, head)
  expect(files.get(path)).toBe(original)
  expect(files.get(other)).toBe(test)
  await expect(readExcerpts(source, head, [{ path: other }])).rejects.toThrow()
  git('update-ref', '--no-deref', 'HEAD', head)
  await assertHead(source, head)
  const [excerpt] = await readExcerpts(source, head, [{ path }])
  expect(excerpt?.text).toBe(original)
  expect(readFileSync(join(source, path), 'utf8')).toBe('tampered')
  await expect(assertHead(source, '0'.repeat(40))).rejects.toThrow()
})

it('rejects unapproved sources and nonregular entries', async () => {
  const head = commit({ [path]: original, [other]: 'class Other { static testMethod void x() {} }', 'force-app/extra.xml': 'x' })
  await expect(readApexProject(source, head)).rejects.toThrow()
  const cited = await readExcerpts(source, head, [{ path }, { path: other, line: 42 }])
  expect(cited.map(file => file.path)).toEqual([path])
  for (const name of [other, '../' + path, root + '../classes/Contest.cls', path + '-meta.xml', root + 'Missing.cls']) {
    await expect(readExcerpts(source, head, [{ path: name }])).rejects.toThrow()
  }
  await expect(readExcerpts(source, head, [{ path, line: 5 }])).rejects.toThrow()
  git('update-index', '--cacheinfo', '120000,' + git('rev-parse', 'HEAD:' + path) + ',' + path)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Link')
  await expect(readExcerpts(source, git('rev-parse', 'HEAD'), [{ path }])).rejects.toThrow()
  await expect(readExcerpts(source, head, [{ path }])).rejects.toThrow()
})

it('rejects incomplete, oversized and binary projects', async () => {
  let head = commit({ [path]: original })
  await expect(readApexProject(source, head)).rejects.toThrow()
  head = commit({ [path + '-meta.xml']: '<ApexClass/>', [path]: 'A'.repeat(2 * 1024 * 1024) })
  await expect(readApexProject(source, head)).rejects.toThrow()
  await expect(readExcerpts(source, head, [{ path }])).rejects.toThrow()
  head = commit({ [path]: 'binary\0data' })
  await expect(readExcerpts(source, head, [{ path }])).rejects.toThrow()
})

it('rejects stale, ambiguous, oversized or unauthorized edits before producing a patch', async () => {
  const head = commit({ [path]: original, [other]: 'class Other {}' })
  const excerpts = await readExcerpts(source, head, [{ path }])
  const edit = { path, originalBlob: excerpts[0]!.originalBlob, firstLine: 2, lastLine: 3, replacement: '  Integer z;' }
  for (const change of [
    { originalBlob: head }, { path: other }, { path: root + '../Contest.cls' }, { firstLine: 0 }, { lastLine: 5 },
    { firstLine: 3.5 }, { firstLine: 4 }, { replacement: '\0' }, { replacement: 'a\rb' }, { replacement: '@isTest' },
    { replacement: 'x\n'.repeat(199) }, { replacement: '  Integer x = 1;\n  Integer y = 2;' }, { script: 'x' },
    { replacement: '// @generated' }, { replacement: "String secret = 'ghp_example';" },
  ]) expect(() => makePatch(head, excerpts, { head, edits: [{ ...edit, ...change }] })).toThrow()
  for (const candidate of [
    { head, edits: [] }, { head, edits: [edit, { ...edit, firstLine: 3 }] }, { head, edits: [edit], extra: true },
    { head: '0'.repeat(40), edits: [edit] },
  ]) expect(() => applyEdits(excerpts, candidate, head)).toThrow()
  expect(() => makePatch(head, [{ ...excerpts[0]!, text: 'spoof' }], { head, edits: [edit] })).toThrow()
})
