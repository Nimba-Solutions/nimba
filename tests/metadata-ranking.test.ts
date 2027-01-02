import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { changeSettings, settings } from '../src/policy.js'
import { benchmark, metrics } from './metadata-ranking.js'

// Group synonyms without inspecting component names, expected ranks or query IDs.
const concepts = [
  /expire|expiration|agreement/i, /venue|capacity|guests/i, /heavy|weight|mass/i, /arriv|delivery date/i,
  /ticket|admission/i, /carrier|tracking/i, /invoice|reconciliation/i, /payment/i,
  /price|fee|cost/i, /conference|registration/i, /subscription/i, /shipment/i,
]

function vector(text: string) {
  return [0.1, ...concepts.map(pattern => Number(pattern.test(text)))]
}

it('counts missing results as zero and distinguishes first place from a top-three match', () => {
  expect(metrics([1, 2, 4, 0])).toEqual({ count: 4, top1: 0.25, top3: 0.5, mrr10: 0.4375 })
})

it('ranks ambiguous Salesforce fields with deterministic local embeddings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-rank-home-'))
  try {
    for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
    vi.stubEnv('NIMBA_POLICY', '{"metadataCache":"deny"}')
    const root = join(home, 'settings')
    await mkdir(root)
    changeSettings(root, 'project', settings(root).project, { embeddingModel: 'fixture' }, false)
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url === 'http://127.0.0.1:11434/api/tags') return Response.json({ models: [{ name: 'fixture', digest: 'a'.repeat(64) }] })
      expect(url).toBe('http://127.0.0.1:11434/api/embed')
      const { input } = JSON.parse(String(init.body))
      return Response.json({ embeddings: input.map(vector) })
    })
    const report = await benchmark(root, 'fixture')
    expect(report.top1).toBe(1)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
})
