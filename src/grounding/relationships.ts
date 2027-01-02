import type { Member } from './cache.js'
import type { Evidence } from './evidence.js'
import { standardRelationships } from './standard-relationships.js'

type Join = { field: string; destination: string }

/** A relationship name identifies a join only in the context of the source object. */
export function relationships(source: Member[]) {
  const joins = new Map<string, Join | null>()
  function register(key: string, join: Join) {
    const id = key.toLowerCase()
    joins.set(id, joins.has(id) ? null : join)
  }
  for (const [owner, entries] of Object.entries(standardRelationships)) {
    for (const entry of entries) {
      const [relation, field, destination] = entry.split(':')
      if (!relation || !field || !destination) continue
      register(owner + '.' + relation, { field: field.includes('.') ? field : owner + '.' + field, destination })
    }
  }
  for (const { name, lookup } of source) {
    if (!lookup || !/__c$/i.test(name)) continue
    const owner = name.split('.')[0]!
    register(name.slice(0, -1) + 'r', { field: name, destination: lookup.parent })
    if (lookup.child) register(lookup.parent + '.' + lookup.child + '__r', { field: name, destination: owner })
  }
  return (fact: Evidence): Evidence[] => {
    if (fact.targetType !== 'Relationship') return [fact]
    const parts = fact.reference.split('.')
    const objectOnly = fact.role === 'child-object' || fact.role === 'child-query' && parts.length === 2
    const field = objectOnly ? undefined : parts.pop()
    let object = parts.shift()
    if (!object || !parts.length) return [fact]
    const result: Evidence[] = []
    for (const part of parts) {
      const join = joins.get((object + '.' + part).toLowerCase())
      if (!join) return [...result, fact]
      result.push({ ...fact, reference: join.field, relationshipPath: fact.reference, targetType: 'CustomField', role: 'lookup' })
      object = join.destination
    }
    result.push({ ...fact, reference: field ? object + '.' + field : object,
      relationshipPath: fact.reference, targetType: field ? 'CustomField' : 'CustomObject' })
    return result
  }
}
