import { realpath } from 'node:fs/promises'
import { OllamaError, ollamaEmbedder, ollamaModelDigest, retrievalText, semanticSearch,
  SourceVectorCache, type Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { metadataSettings, modelPolicy } from '../policy.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { snapshot } from './cache.js'
import type { MetadataItem } from './query.js'
import { rank } from './ranking.js'

type Store = { root: string; file?: string; key: string; cache: SourceVectorCache; dirty: boolean }
let active: Store | undefined

async function storeFor(root: string, key: string, persist: boolean, logger?: Logger) {
  const file = persist ? await snapshot(root, 'vectors').catch(() => undefined) : undefined
  if (active?.root === root && active.key === key && active.file === file) return active
  const cache = new SourceVectorCache()
  if (file) await cache.load(file).catch(() => logger?.warn('Could not load saved embeddings. Rebuilding from source.'))
  return active = { root, key, file, cache, dirty: false }
}

async function save(store: Store, logger?: Logger) {
  if (!store.file || !store.dirty || !metadataSettings(store.root).persist) return
  try {
    await store.cache.save(store.file)
    store.dirty = false
  } catch {
    logger?.warn('Embeddings are available in memory. Check permissions on ~/.nimba/metadata to reuse them after a restart.')
  }
}

function progress(store: Store, logger?: Logger) {
  let last = -1
  let checkpoint = 0
  return async ({ completed, total, cached, embedded }: { completed: number; total: number; cached: number; embedded: number }) => {
    const pending = total - cached
    if (!pending) return
    const step = Math.floor(10 * embedded / pending)
    if (step !== last && (pending > 32 || cached > 0)) {
      logger?.info('Embedding metadata · ' + completed + '/' + total + (cached ? ' · ' + cached + ' cached' : ''))
      last = step
    }
    if (embedded > checkpoint) store.dirty = true
    if (embedded >= checkpoint + 1024 && completed < total) {
      checkpoint = embedded
      await save(store, logger)
    }
  }
}

type Search = {
  directory: string; items: MetadataItem[]; query: string; limit: number; signal?: AbortSignal; logger?: Logger
  describe: (item: MetadataItem) => string[]
}

export async function semantic({ directory, items, query, limit, signal, logger, describe }: Search) {
  const root = await realpath(directory)
  const { model, persist } = metadataSettings(root)
  if (!model) throw new NimbaError('METADATA_MODEL', 'Choose an installed Ollama embedding model with nimba settings set embeddingModel <name>.')
  const policy = modelPolicy({})
  if (!items.length) return []
  const started = Date.now()
  const waiting = setInterval(() => logger?.info('Waiting for Ollama · ' + model + ' · ' + Math.floor((Date.now() - started) / 1000) + 's'), 10000)
  let store: Store | undefined
  try {
    const digest = await ollamaModelDigest(model, signal)
    store = await storeFor(root, model + ':' + digest, persist, logger)
    const embed = ollamaEmbedder(model)
    const format = retrievalText(model)
    const hits = await semanticSearch(items, format.query(query), item => {
      const [title, ...context] = describe(item)
      return [format.document(title ?? item.name, context.join(' '))]
    }, items.length, {
      signal, cache: store.cache, model: store.key, batchSize: 32,
      onProgress: progress(store, logger),
      async embed(texts, cancel) {
        policy.reserve()
        if (metadataSettings(root).model !== model) throw new NimbaError('MODEL_CHANGED', 'The embedding model changed. Repeat the search.')
        const response = await embed(texts, cancel)
        clearInterval(waiting)
        return response
      },
    })
    return rank(hits, query, describe, limit)
  } catch (error) {
    throwIfCancelled(signal)
    if (error instanceof NimbaError) throw error
    if (error instanceof OllamaError) throw new NimbaError('OLLAMA_' + error.code.toUpperCase(), error.message)
    throw new NimbaError('METADATA_EMBEDDING', 'Check the local Ollama service and embeddingModel setting. Use keyword search to skip embeddings.')
  } finally {
    clearInterval(waiting)
    if (store) await save(store, logger)
  }
}
