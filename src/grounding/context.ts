import { gitFileHistory, ollamaEmbedder, semanticSearch, SourceVectorCache } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { enforce, metadataSettings, modelPolicy } from '../policy.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { sensitiveSource } from '../services/redact.js'
import type { History, MetadataItem } from './query.js'

export async function history(directory: string, target: MetadataItem, limit: number, signal?: AbortSignal): Promise<History> {
  enforce('scripts', directory)
  try {
    const commits = await gitFileHistory(directory, target.paths, limit + 1, signal)
    return { scope: 'git-history', target, truncated: commits.length > limit,
      commits: commits.slice(0, limit).map(({ id, date, subject }) => ({
        id, date, subject: sensitiveSource(subject) ? '[hidden]' : subject.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300),
      })) }
  } catch {
    throwIfCancelled(signal)
    throw new NimbaError('METADATA_HISTORY', 'Check that Git is installed and the project has a readable commit history.')
  }
}

let vectors: { directory: string; model: string; cache: SourceVectorCache } | undefined

export async function semantic(directory: string, items: MetadataItem[], query: string, limit: number, signal?: AbortSignal) {
  const { model } = metadataSettings(directory)
  if (!model) throw new NimbaError('METADATA_MODEL', 'Choose an installed Ollama embedding model with nimba settings set embeddingModel <name>.')
  const policy = modelPolicy({})
  if (!vectors || vectors.directory !== directory || vectors.model !== model) {
    vectors = { directory, model, cache: new SourceVectorCache() }
  }
  try {
    const embed = ollamaEmbedder(model)
    const hits = await semanticSearch(items, query, item =>
      [item.name, item.label ?? '', item.description ?? '', item.type, item.dataType ?? ''], limit, {
      signal, cache: vectors.cache, model, batchSize: 32,
      embed: (texts, cancel) => {
        policy.reserve()
        return embed(texts, cancel)
      },
    })
    return hits.map(({ item, score }) => ({ ...item, similarity: score }))
  } catch (error) {
    throwIfCancelled(signal)
    if (error instanceof NimbaError) throw error
    throw new NimbaError('METADATA_EMBEDDING', 'Check the local Ollama service and embeddingModel setting. Use keyword search to skip embeddings.')
  }
}
