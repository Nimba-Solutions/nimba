import { resolve } from 'node:path'
import { it, vi } from 'vitest'
import { metadataSettings } from '../src/policy.js'
import { benchmark } from './metadata-ranking.js'

it('ranks synthetic Salesforce fields with the configured local Ollama model', async () => {
  const root = resolve(process.env.NIMBA_BENCHMARK_SETTINGS || process.cwd())
  const { model } = metadataSettings(root)
  if (!model) throw new Error('Select an installed model with nimba settings set embeddingModel <name>.')
  // Keep checkout permissions and per-search request budgets, but never persist synthetic data.
  const policy = JSON.parse(process.env.NIMBA_POLICY ?? '{}')
  vi.stubEnv('NIMBA_POLICY', JSON.stringify({ ...policy, metadataCache: 'deny' }))
  try { await benchmark(root, model) }
  finally { vi.unstubAllEnvs() }
})
