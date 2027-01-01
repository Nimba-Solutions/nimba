import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { applyVerifiedPatch, cleanRevision } from '../src/recovery/local-patch.js'
import { makePatch, readExcerpts } from '../src/recovery/patch.js'

const classes = 'force-app/main/default/classes'
const file = classes + '/Demo.cls'
const test = classes + '/Example.cls'
const original = 'public class Demo {\n  Integer x = missing;\n}\n'
const signal = new AbortController().signal
let directory: string, head: string, patch: string

function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: directory, encoding: 'utf8', windowsHide: true }).trim()
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba local patch '))
  await mkdir(join(directory, classes), { recursive: true })
  await writeFile(join(directory, file), original)
  await writeFile(join(directory, test), '@isTest class Example {}\n')
  await writeFile(join(directory, '.gitignore'), 'Ignored.cls\n')
  git('init', '-q', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false')
  git('add', '.')
  git('commit', '-qm', 'Fixture')
  head = git('rev-parse', 'HEAD')
  const excerpts = await readExcerpts(directory, head, [{ path: file }])
  patch = makePatch(head, excerpts, { head, edits: [
    { path: file, originalBlob: excerpts[0]!.originalBlob, firstLine: 2, lastLine: 2, replacement: '  Integer x = 1;' },
  ] })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

it('applies a verified Apex patch without staging, committing, or changing unrelated untracked files', async () => {
  await writeFile(join(directory, 'notes.txt'), 'work in progress')
  expect(await cleanRevision(directory)).toBe(head)
  expect(await applyVerifiedPatch(directory, head, patch, signal)).toEqual([file])
  expect(await readFile(join(directory, file), 'utf8')).toBe(original.replace('missing', '1'))
  expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('work in progress')
  expect(git('diff', '--cached')).toBe('')
  expect(git('rev-parse', 'HEAD')).toBe(head)
})

it.runIf(process.platform === 'win32')('accepts a Windows path with different casing', async () => {
  expect(await cleanRevision(directory.toUpperCase())).toBe(head)
})

it('preserves the CRLF working copy of an LF blob', async () => {
  git('config', 'core.autocrlf', 'true')
  const windows = original.replaceAll('\n', '\r\n')
  await rm(join(directory, file))
  git('checkout-index', '-u', '--', file)
  expect(await readFile(join(directory, file), 'utf8')).toBe(windows)
  expect(await cleanRevision(directory)).toBe(head)
  expect(await applyVerifiedPatch(directory, head, patch, signal)).toEqual([file])
  expect(await readFile(join(directory, file), 'utf8')).toBe(windows.replace('missing', '1'))
})

it('declines unstaged, staged, and ignored metadata changes made after verification', async () => {
  const target = join(directory, classes, 'Ignored.cls')
  await writeFile(target, 'class Ignored {}')
  await expect(cleanRevision(directory)).rejects.toMatchObject({ code: 'RECOVERY_CHECKOUT' })
  await rm(target)
  await writeFile(join(directory, file), 'new edits')
  await expect(applyVerifiedPatch(directory, head, patch, signal)).rejects.toMatchObject({ code: 'RECOVERY_PATCH' })
  git('add', file)
  await expect(cleanRevision(directory)).rejects.toMatchObject({ code: 'RECOVERY_CHECKOUT' })
  expect(await readFile(join(directory, file), 'utf8')).toBe('new edits')
})

it('checks the revision again, even if the target still matches', async () => {
  git('commit', '--allow-empty', '-qm', 'Changed revision')
  await expect(applyVerifiedPatch(directory, head, patch, signal)).rejects.toMatchObject({ code: 'RECOVERY_PATCH' })
  expect(await readFile(join(directory, file), 'utf8')).toBe(original)
})

it('rejects a partial project, invalid targets, tests, stale context and cancellation', async () => {
  await expect(cleanRevision(join(directory, classes))).rejects.toThrow()
  for (const invalid of ['', patch.replaceAll(file, '../Demo.cls'), patch.replaceAll(file, test),
    patch.replace('missing', 'stale'), patch + patch]) {
    await expect(applyVerifiedPatch(directory, head, invalid, signal)).rejects.toMatchObject({ code: 'RECOVERY_PATCH' })
  }
  await expect(applyVerifiedPatch(directory, head, patch, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readFile(join(directory, file), 'utf8')).toBe(original)
})

it('refuses to follow a redirected source directory', async () => {
  const target = join(directory, 'redirect')
  await rename(join(directory, classes), target)
  await symlink(target, join(directory, classes), 'junction')
  await expect(applyVerifiedPatch(directory, head, patch, signal)).rejects.toMatchObject({ code: 'RECOVERY_PATCH' })
  expect(await readFile(join(target, 'Demo.cls'), 'utf8')).toBe(original)
})
