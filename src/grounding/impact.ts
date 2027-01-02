import { dependentKeys } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Entry, MetadataRequest, Matches } from './query.js'

export function aliases(entries: Entry[]) {
  const names = new Map<string, string[]>()
  for (const [i, { item }] of entries.entries()) {
    const name = item.name.toLowerCase()
    const keys = [name]
    if (item.type === 'CustomField' && name.includes('.')) keys.push(name.slice(name.indexOf('.') + 1))
    for (const key of keys) {
      const group = names.get(key) ?? []
      group.push(String(i))
      names.set(key, group)
    }
  }
  return names
}

export function target(entries: Entry[], request: { name: string; type?: string; package?: string }): Entry {
  const name = request.name.toLowerCase()
  const matches = entries.filter(({ item }) => item.name.toLowerCase() === name &&
    (!request.type || item.type === request.type) && (!request.package || item.package === request.package))
  if (!matches.length) throw new NimbaError('METADATA_MISSING', 'Use the full name returned by metadata search.')
  if (matches.length > 1) throw new NimbaError('METADATA_AMBIGUOUS', 'Specify the component type and package to identify one component.')
  return matches[0]!
}

type Impact = Extract<MetadataRequest, { name: string }>
export function impact(entries: Entry[], request: Impact): Matches {
  const names = aliases(entries)
  const root = String(entries.indexOf(target(entries, request)))
  const edges = new Map<string, string[]>()
  const ambiguous = new Set<string>()
  for (const [i, entry] of entries.entries()) {
    const targets = new Set<string>()
    for (const ref of entry.references) {
      const ids = names.get(ref.toLowerCase()) ?? []
      for (const id of ids) {
        targets.add(id)
        if (ids.length > 1) ambiguous.add(i + ':' + id)
      }
    }
    edges.set(String(i), [...targets])
  }
  const { depth = 1, limit = 10 } = request
  const hits = dependentKeys(root, edges, depth)
  const seen = new Map([[root, false]])
  const items = hits.slice(0, limit).map(id => {
    const via = edges.get(id)!.find(parent => seen.has(parent))!
    const uncertain = seen.get(via) || ambiguous.has(id + ':' + via)
    seen.set(id, uncertain)
    return { ...entries[Number(id)]!.item, via: entries[Number(via)]!.item.name, ambiguous: uncertain }
  })
  return { scope: 'static-references', target: entries[Number(root)]!.item, items, truncated: hits.length > limit }
}
