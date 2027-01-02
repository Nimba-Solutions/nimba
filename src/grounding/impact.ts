import { dependentKeys } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Entry, MetadataRequest, Matches, MetadataItem, Neighbors } from './query.js'

export function aliases(entries: Entry[]) {
  const names = new Map<string, string[]>()
  for (const [i, { item }] of entries.entries()) {
    const name = item.name.toLowerCase()
    const keys = [name]
    if (item.type === 'ReportType' && !name.endsWith('__c')) keys.push(name + '__c')
    if (item.type === 'CustomField' && name.includes('.')) keys.push(name.slice(name.indexOf('.') + 1))
    for (const key of keys) {
      const group = names.get(key) ?? []
      group.push(String(i))
      names.set(key, group)
    }
  }
  return (fact: Entry['evidence'][number]) => {
    if (fact.kind === 'dynamic') return []
    const hits = names.get(fact.reference.toLowerCase()) ?? []
    return fact.targetType ? hits.filter(id => entries[Number(id)]!.item.type === fact.targetType) : hits
  }
}

export function target(entries: Entry[], request: { name: string; type?: string; package?: string }): Entry {
  const name = request.name.toLowerCase()
  const matches = entries.filter(({ item }) => item.name.toLowerCase() === name &&
    (!request.type || item.type === request.type) && (!request.package || item.package === request.package))
  if (!matches.length) throw new NimbaError('METADATA_MISSING', 'Use the full name returned by metadata search.')
  if (matches.length > 1) throw new NimbaError('METADATA_AMBIGUOUS', 'Specify the component type and package to identify one component.')
  return matches[0]!
}

function links(entry: Entry, names: ReturnType<typeof aliases>) {
  const found = new Map<string, { ambiguous: boolean; path: string }>()
  for (const fact of entry.evidence) {
    const ids = names(fact)
    for (const id of ids) {
      if (!found.has(id) || (ids.length === 1 && found.get(id)?.ambiguous)) {
        found.set(id, { ambiguous: ids.length > 1, path: fact.path })
      }
    }
  }
  return found
}

function record(group: Neighbors, item: MetadataItem, path: string, ambiguous: boolean) {
  group.total++
  if (group.examples.length < 3) group.examples.push({ name: item.name, type: item.type, package: item.package, path, ambiguous })
}

export function enrich(entries: Entry[], items: MetadataItem[]) {
  const names = aliases(entries)
  const selected = new Map<string, NonNullable<MetadataItem['references']>>()
  for (const item of items.slice(0, 3)) {
    const index = entries.findIndex(e => e.item.name === item.name && e.item.package === item.package && e.item.type === item.type)
    if (index < 0) continue
    item.references = { uses: { total: 0, examples: [] }, usedBy: { total: 0, examples: [] } }
    selected.set(String(index), item.references)
  }
  for (const [i, entry] of entries.entries()) {
    const from = selected.get(String(i))
    for (const [id, link] of links(entry, names)) {
      if (id === String(i)) continue
      const to = selected.get(id)
      if (from) record(from.uses, entries[Number(id)]!.item, link.path, link.ambiguous)
      if (to) record(to.usedBy, entry.item, link.path, link.ambiguous)
    }
  }
}

// A DML statement can fire a trigger without depending on its presence at deploy time.
function activations(entries: Entry[]) {
  const byEvent = new Map<string, Set<number>>()
  for (const [index, entry] of entries.entries()) {
    if (entry.inactive || entry.item.type !== 'ApexTrigger') continue
    for (const { role, reference } of entry.evidence) {
      const event = /^(?:before|after)-(insert|update|delete|undelete)$/.exec(role ?? '')?.[1]
      if (!event) continue
      const key = reference.toLowerCase() + ':' + event
      const ids = byEvent.get(key) ?? new Set<number>()
      ids.add(index)
      byEvent.set(key, ids)
    }
  }
  return (entry: Entry) => {
    const result = new Map<string, NonNullable<MetadataItem['activation']>>()
    for (const { role, reference, path, line } of entry.evidence) {
      if (!role?.startsWith('dml-')) continue
      const operation = role.slice(4)
      const events = operation === 'upsert' ? ['insert', 'update'] : operation === 'merge' ? ['update', 'delete'] : [operation]
      for (const event of events) {
        for (const index of byEvent.get(reference.toLowerCase() + ':' + event) ?? []) {
          if (!result.has(String(index))) result.set(String(index), { operation, object: reference, path, line })
        }
      }
    }
    return result
  }
}

type Impact = Extract<MetadataRequest, { name: string }>
export function impact(entries: Entry[], request: Impact): Matches {
  const names = aliases(entries)
  const root = String(entries.indexOf(target(entries, request)))
  const edges = new Map<string, string[]>()
  const ambiguous = new Set<string>()
  const dispatch = activations(entries)
  const events = new Map<string, NonNullable<MetadataItem['activation']>>()
  for (const [i, entry] of entries.entries()) {
    const targets = links(entry, names)
    for (const [id, link] of targets) if (link.ambiguous) ambiguous.add(i + ':' + id)
    const ids = [...targets.keys()]
    for (const [id, event] of dispatch(entry)) {
      if (targets.has(id) || id === String(i)) continue
      ids.push(id)
      events.set(i + ':' + id, event)
    }
    edges.set(String(i), ids)
  }
  const { depth = 1, limit = 10 } = request
  const hits = dependentKeys(root, edges, depth)
  const seen = new Map([[root, false]])
  const items = hits.slice(0, limit).map(id => {
    const via = edges.get(id)!.find(parent => seen.has(parent))!
    const activation = events.get(id + ':' + via)
    const uncertain = !!activation || seen.get(via) || ambiguous.has(id + ':' + via)
    seen.set(id, uncertain)
    return { ...entries[Number(id)]!.item, via: entries[Number(via)]!.item.name, ambiguous: uncertain, ...activation && { activation } }
  })
  return { scope: 'static-references', target: entries[Number(root)]!.item, items, truncated: hits.length > limit }
}
