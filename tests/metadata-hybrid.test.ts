import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { changeSettings, settings } from '../src/policy.js'
import { metadata } from '../src/grounding/catalog.js'
import { logger } from '../src/cli/terminal.js'

let home: string, root: string, revision: string
const batches: string[][] = []
const search = { query: 'What should I charge?', semantic: true }

async function field(pkg: string, object: string, help: string) {
  const folder = join(root, pkg, 'objects', object, 'fields')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'Fee__c.field-meta.xml'),
    '<CustomField><label>Fee</label><inlineHelpText>' + help + '</inlineHelpText></CustomField>')
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nimba-hybrid-'))
  root = join(home, 'project')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('NIMBA_POLICY', undefined)
  await field('billing', 'Contract', 'Annual price')
  await field('events', 'Registration__c', 'Ticket price')
  await writeFile(join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [
    { path: 'billing', package: 'Revenue' }, { path: 'events', package: 'Conference' },
  ] }))
  changeSettings(root, 'project', settings(root).project, { embeddingModel: 'test' }, false)
  revision = 'a'.repeat(64)
  batches.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'test:latest', digest: revision }] })
    const { input } = JSON.parse(String(init.body))
    batches.push(input)
    return Response.json({ embeddings: input.map(() => [0.8, 0.6]) })
  })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

it('reuses document vectors after restart and refreshes edits and model replacements', async () => {
  await metadata(root, search)
  expect(batches.map(batch => batch.length)).toEqual([1, 2])
  const folder = join(home, '.nimba', 'metadata')
  const path = join(folder, (await readdir(folder)).find(name => name.endsWith('.vectors.json'))!)
  const saved = await readFile(path, 'utf8')
  for (const value of [search.query, 'Fee__c', 'Annual price', 'Ticket price']) expect(saved).not.toContain(value)
  batches.length = 0
  vi.resetModules()
  const restarted = await import('../src/grounding/catalog.js')
  await restarted.metadata(root, search)
  expect(batches).toEqual([[search.query]])
  batches.length = 0
  await field('billing', 'Contract', 'Monthly price')
  await restarted.metadata(root, search)
  expect(batches).toEqual([[search.query], [expect.stringContaining('Monthly price')]])
  batches.length = 0
  revision = 'b'.repeat(64)
  await restarted.metadata(root, search)
  expect(batches.map(batch => batch.length)).toEqual([1, 2])
})

it('resolves equal cosine scores using object, package, identifier and help text', async () => {
  for (const query of ['registration fee', 'Conference fee', 'Registration__c.Fee__c', 'ticket price']) {
    const result = await metadata(root, { query, semantic: true, limit: 1 })
    expect(result.items[0]).toMatchObject({ name: 'Registration__c.Fee__c', similarity: 1 })
    expect(result.items[0]?.rankScore).toBeGreaterThan(1)
  }
})

it('resumes completed batches after a failed request without leaking queries in progress', async () => {
  await mkdir(join(root, 'billing/classes'))
  for (let i = 0; i < 36; i++) await writeFile(join(root, 'billing/classes/Example' + i + '.cls'), 'class Example' + i + ' {}')
  const info = vi.fn()
  const original = fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (batches.length === 2) throw new Error('private request')
    return original(url, init)
  })
  await expect(metadata(root, search, undefined, undefined, { ...logger, info })).rejects.toMatchObject({ code: 'OLLAMA_UNAVAILABLE' })
  expect(info.mock.calls.flat().join(' ')).toContain('32/38')
  expect(info.mock.calls.flat().join(' ')).not.toContain(search.query)
  vi.stubGlobal('fetch', original)
  vi.resetModules()
  batches.length = 0
  const restarted = await import('../src/grounding/catalog.js')
  await restarted.metadata(root, search)
  expect(batches.map(batch => batch.length)).toEqual([1, 6])
})

it('keeps denied caches off disk and explains a missing model', async () => {
  vi.stubEnv('NIMBA_POLICY', '{"metadataCache":"deny"}')
  await metadata(root, search)
  await expect(readdir(join(home, '.nimba', 'metadata'))).rejects.toMatchObject({ code: 'ENOENT' })
  vi.stubGlobal('fetch', async () => Response.json({ models: [] }))
  await expect(metadata(root, search)).rejects.toMatchObject({ code: 'OLLAMA_MISSING' })
})
