import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { componentId, tooling, toolingLimit } from './org-components.js'
import type { Endpoint as Side, Pair } from './org-reference.js'

type Filter = { key: keyof Side; sql: string; accepts: (side: Side) => boolean }
type Split = [Filter, Filter]

const limit = () => new NimbaError('METADATA_ORG_LIMIT',
  'The dependency query still exceeds the Tooling API limits. Nimba cannot verify all references for this selection.')
const inconsistent = () => new NimbaError('METADATA_ORG_REFERENCE',
  'Salesforce returned inconsistent results across dependency queries. Retry when metadata changes have stopped.')

/** Both halves cover the entire domain, including nulls and values missing from the capped sample. */
function divide(field: string, key: keyof Side, values: string[]): Split {
  const allow = values.map(value => field + ' = ' + quote(value)).join(' OR ')
  const deny = values.map(value => field + ' != ' + quote(value)).join(' AND ')
  const selected = new Set<string | null>(values)
  return [
    { key, sql: '(' + allow + ')', accepts: side => selected.has(side[key]) },
    { key, sql: '(' + field + ' = null OR (' + deny + '))', accepts: side => !selected.has(side[key]) },
  ]
}

function partition(prefix: string, sides: Side[], filters: Filter[]): Split {
  const types = new Set(sides.map(side => side.type))
  const namespaces = new Set(sides.map(side => side.namespace))
  // Salesforce rejects an explicit StandardEntity filter. Keep those rows in the remainder.
  const type = [...types].find(value => /^\w{1,100}$/.test(value) && value.toLowerCase() !== 'standardentity')
  if (type && (types.size > 1 || !filters.length)) return divide(prefix + 'Type', 'type', [type])
  if (namespaces.size > 1 || !filters.some(filter => filter.key === 'namespace')) {
    const namespace = [...namespaces].find(value => value && /^\w{1,100}$/.test(value))
    if (namespace) return divide(prefix + 'Namespace', 'namespace', [namespace])
    if (namespaces.has(null)) return [
      { key: 'namespace', sql: prefix + 'Namespace = null', accepts: side => side.namespace === null },
      { key: 'namespace', sql: prefix + 'Namespace != null', accepts: side => side.namespace !== null },
    ]
  }
  const ids = new Set(sides.flatMap(side => side.id && componentId.test(side.id) ? [side.id] : []))
  if (ids.size < 2) throw limit()
  // Keep both GET requests below the URL budget, without range operators, LIKE or IN.
  return divide(prefix + 'Id', 'id', [...ids].slice(0, Math.min(96, Math.ceil(ids.size / 2))))
}

function confirm(sample: Pair[], complete: Pair[]) {
  const counts = new Map<string, number>()
  for (const row of complete) {
    const key = JSON.stringify(row)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const row of sample) {
    const key = JSON.stringify(row)
    const count = counts.get(key)
    if (!count) throw inconsistent()
    counts.set(key, count - 1)
  }
}

export type DependencyBudget = { queries: number; rows: number }

export async function dependencyRows(org: Org, query: string, incoming: boolean, parse: (row: unknown) => Pair,
  budget: DependencyBudget, signal?: AbortSignal) {
  const prefix = incoming ? 'MetadataComponent' : 'RefMetadataComponent'
  const other = (pair: Pair) => incoming ? pair.from : pair.to
  async function fetch(filters: Filter[]): Promise<Pair[]> {
    const soql = query + filters.map(filter => ' AND ' + filter.sql).join('')
    if (encodeURIComponent(soql).length > 7500 || filters.length && --budget.queries < 0) throw limit()
    const rows = (await tooling(org, soql, signal, 'partition')).map(parse)
    if (rows.some(row => filters.some(filter => !filter.accepts(other(row))))) throw inconsistent()
    if (rows.length < toolingLimit) {
      budget.rows -= rows.length
      if (budget.rows < 0) throw limit()
      return rows
    }
    const first = JSON.stringify(rows[0])
    if (budget.rows < toolingLimit || rows.every(row => JSON.stringify(row) === first)) throw limit()
    const [left, right] = partition(prefix, rows.map(other), filters)
    const complete = [...await fetch([...filters, left]), ...await fetch([...filters, right])]
    confirm(rows, complete)
    return complete
  }
  return fetch([])
}
