import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { metadata } from '../src/grounding/catalog.js'
import { changeSettings, settings, withPolicy } from '../src/policy.js'

let home: string, root: string, cache: string, file: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'metadata-context-'))
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('NIMBA_POLICY', undefined)
  root = join(home, 'project')
  cache = join(home, '.nimba', 'metadata')
  await mkdir(join(root, 'src/classes'), { recursive: true })
  await writeFile(join(root, 'sfdx-project.json'), '{"packageDirectories":[{"path":"src"}]}')
  file = join(root, 'src/classes/Renewals.cls')
  await writeFile(file, 'class Renewals { /* private implementation */ }')
  await writeFile(join(root, 'src/classes/Invoice.cls'), 'class Invoice {}')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

function edit(patch: Record<string, unknown>) {
  return changeSettings(root, 'project', settings(root).project, patch, false)
}
it('persists parsed source only, restores after restart and recovers from corrupt snapshots', async () => {
  const query = { query: 'Renewals' }
  const original = await metadata(root, query)
  const path = join(cache, (await readdir(cache))[0]!)
  const saved = await readFile(path, 'utf8')
  expect(saved).toContain('Renewals')
  expect(saved).not.toContain('private implementation')
  vi.resetModules()
  const next = await import('../src/grounding/catalog.js')
  expect(await next.metadata(root, query)).toEqual(original)
  await writeFile(path, 'invalid JSON')
  vi.resetModules()
  const restarted = await import('../src/grounding/catalog.js')
  expect(await restarted.metadata(root, query)).toEqual(original)
  await rm(file)
  expect((await restarted.metadata(root, query)).items).toHaveLength(0)
  expect(await readFile(path, 'utf8')).not.toContain('Renewals')
})

it('obeys restrictions on disk persistence, subprocesses and model requests', async () => {
  vi.stubEnv('NIMBA_POLICY', JSON.stringify({ metadataCache: 'deny', scripts: 'deny', modelData: 'deny' }))
  edit({ embeddingModel: 'test' })
  const query = { query: 'expiration' }
  await metadata(root, query)
  await expect(readdir(cache)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(metadata(root, { history: 'Renewals' })).rejects.toMatchObject({ code: 'POLICY_DENIED' })
  await expect(withPolicy(root, () => metadata(root, { ...query, semantic: true }))).rejects.toMatchObject({ code: 'POLICY_DENIED' })
})

it('returns redacted Git history for current component paths only', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=dev@example.org', '-c', 'user.name=Dev',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, windowsHide: true })
  git('init', '-q')
  git('add', 'src/classes/Renewals.cls')
  git('commit', '-qm', 'Add renewals')
  await writeFile(file, 'class Renewals { Date nextDate; }')
  git('commit', '-qam', 'Contact dev@example.org')
  git('add', 'src/classes/Invoice.cls')
  git('commit', '-qm', 'Add invoice')
  const limited = await metadata(root, { history: 'Renewals', limit: 1 })
  expect(limited).toMatchObject({ scope: 'git-history', truncated: true, commits: [{ subject: '[hidden]' }] })
  const all = await metadata(root, { history: 'Renewals' })
  expect(all.commits.map(c => c.subject)).toEqual(['[hidden]', 'Add renewals'])
}, 20000)

it('uses only local embeddings, counts batches, caches vectors and rejects org enrichment', async () => {
  const inputs: string[][] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'example:latest', digest: 'a'.repeat(64) }] })
    expect(String(url)).toBe('http://127.0.0.1:11434/api/embed')
    expect(init.redirect).toBe('error')
    const { input } = JSON.parse(String(init.body))
    inputs.push(input)
    return Response.json({ embeddings: input.map((text: string) => /expiration|renewals/i.test(text) ? [1, 0] : [0, 1]) })
  })
  const query = { query: 'expiration', semantic: true }
  const search = () => withPolicy(root, () => metadata(root, query))
  await expect(search()).rejects.toMatchObject({ code: 'METADATA_MODEL' })
  edit({ embeddingModel: 'example', maxRequests: 1 })
  await expect(search()).rejects.toMatchObject({ code: 'RECOVERY_BUDGET' })
  edit({ maxRequests: 2 })
  expect((await search()).items[0]).toMatchObject({ name: 'Renewals', similarity: 1 })
  expect(inputs.flat().join(' ')).not.toContain('private implementation')
  inputs.length = 0
  await search()
  expect(inputs).toEqual([['expiration']])
  await expect(metadata(root, { ...query, org: 'dev', object: 'Contract' })).rejects.toMatchObject({ code: 'METADATA_SCOPE' })
})
