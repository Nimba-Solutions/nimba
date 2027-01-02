import { SourceIndex } from '@db-lyon/flowkit'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { metadataSettings } from '../policy.js'
import { redact, sensitiveSource } from '../services/redact.js'
import { parse, type Component } from './parse.js'
import { kinds, validReference } from './evidence.js'
import { dynamic } from './apex-references.js'

export type Member = Component & { path: string }
const version = 'salesforce-source-11'
const safe = z.string().refine(value => !sensitiveSource(value))
const schema = z.strictObject({
  type: safe, name: safe, path: z.string(), references: z.array(safe),
  evidence: z.array(z.strictObject({
    reference: safe, kind: z.enum(kinds), role: z.string().regex(/^[a-zA-Z][a-zA-Z-]{0,39}$/).optional(),
    line: z.int().positive(), targetType: safe.regex(/^\w+$/).optional(),
  }).refine(entry => validReference(entry.reference, entry.targetType) &&
    (entry.kind !== 'dynamic' || dynamic.includes(entry.reference) ||
      (entry.reference === 'lightningFlow' && entry.targetType === 'Flow' && entry.role === 'screen')))),
  inactive: z.boolean().optional(),
  testClass: z.boolean().optional(),
  incomplete: z.boolean().optional(),
  lookup: z.strictObject({ parent: safe.regex(/^\w+$/), child: safe.regex(/^\w+$/).optional() }).optional(),
  label: safe.optional(), dataType: safe.optional(), description: safe.optional(), help: safe.optional(),
})

function decode(value: unknown, path: string): Member {
  const item = schema.parse(value)
  if (item.path !== path) throw new Error('Cached source path changed.')
  return item
}

function members(path: string, content: string): Member[] {
  try {
    return parse(path, content).map(component => ({ ...component, path }))
  } catch {
    throw new NimbaError('METADATA_PARSE', 'Cannot index ' + redact(path) + '. Check the metadata syntax.')
  }
}

export async function snapshot(root: string, kind: 'source' | 'vectors' = 'source') {
  const home = await realpath(homedir())
  const path = relative(root, home)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) return
  const parent = join(home, '.nimba')
  const info = await lstat(parent).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info && !info.isDirectory()) return
  return join(parent, 'metadata', createHash('sha256').update(root).digest('hex') + (kind === 'vectors' ? '.vectors.json' : '.json'))
}

function createIndex(root: string) {
  return { root, source: new SourceIndex<Member>(), files: new Map<string, string>(), saved: false }
}
let current: ReturnType<typeof createIndex> | undefined

/** Recheck source before accepting any disk entry. An unavailable private cache only costs a reparse. */
export async function indexed(directory: string, files: Map<string, string>) {
  const root = await realpath(directory)
  const persist = metadataSettings(root).persist
  const path = persist ? await snapshot(root).catch(() => undefined) : undefined
  const index = current?.root === root ? current : createIndex(root)
  if (path && index !== current) await index.source.load(path, version, decode).catch(() => undefined)
  const changed = index.files.size !== files.size || [...files].some(([file, body]) => index.files.get(file) !== body)
  index.source.update(files, members)
  index.files = files
  if (path && (changed || !index.saved)) {
    index.saved = await index.source.save(path, version).then(() => true, () => false)
  }
  if (!path) index.saved = false
  current = index
  return index.source.values()
}
