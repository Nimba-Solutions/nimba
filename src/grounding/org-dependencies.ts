import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { dependencyColumns, invalid, readDependency, type Endpoint, type Pair } from './org-reference.js'
import { componentId, fieldNames, flowNames, resolveSeed } from './org-components.js'
import { dependencyRows, type DependencyBudget } from './org-partitions.js'
import type { OrgComponent, OrgEvidence, OrgReference, Vertex } from './report.js'

const columns = dependencyColumns.join(', ')
type Selection = Map<string, OrgComponent>

async function query(org: Org, id: string, incoming: boolean, budget: DependencyBudget, signal?: AbortSignal) {
  const filter = incoming ? 'RefMetadataComponentId' : 'MetadataComponentId'
  const soql = `SELECT ${columns} FROM MetadataComponentDependency WHERE ${filter} = ${quote(id)}`
  return dependencyRows(org, soql, incoming, row => {
    const { from, to } = readDependency(row)
    if ((incoming ? to : from).id !== id) throw invalid()
    return { from, to }
  }, budget, signal)
}

async function qualify(org: Org, pairs: Pair[], known: Selection, warnings: Set<string>, signal?: AbortSignal) {
  const ids = new Set<string>()
  const flows = new Set<string>()
  for (const { from, to } of pairs) {
    for (const end of [from, to]) {
      if (end.type === 'CustomField' && end.id && componentId.test(end.id) && !known.has(end.id)) ids.add(end.id)
      if (end.type === 'Flow' && end.id && componentId.test(end.id) && !known.has(end.id)) flows.add(end.id)
    }
  }
  const fields = await fieldNames(org, [...ids], signal)
  for (const [key, field] of fields) known.set(key, field)
  for (const [key, flow] of await flowNames(org, [...flows], signal)) known.set(key, flow)
  function component({ id, type, name, namespace }: Endpoint): OrgComponent {
    const found = id && known.get(id)
    if (found) {
      if (found.type !== type || (found.namespace ?? null) !== namespace) throw invalid()
      return found
    }
    if (type === 'CustomField') warnings.add('Some field IDs could not be matched to an object. Review unqualified field names in Salesforce.')
    if (type === 'Flow') {
      warnings.add('Some Flow versions could not be identified. Check access to Flow definitions.')
      return { type, name, version: 'unknown', active: false, ...namespace && { namespace } }
    }
    if (type === 'CustomObject' && !name.includes('__')) name += '__c'
    return { type, name, ...namespace && { namespace } }
  }
  const references = new Map<string, OrgReference>()
  for (const { from, to } of pairs) {
    const reference = { from: component(from), to: component(to) }
    references.set(JSON.stringify(reference), reference)
  }
  return [...references.values()]
}

export async function orgDependencies(org: Org, seeds: Vertex[], direction: 'uses' | 'used-by' | 'both',
  signal?: AbortSignal): Promise<OrgEvidence> {
  throwIfCancelled(signal)
  if (seeds.length < 1 || seeds.length > 10) {
    throw new NimbaError('METADATA_ORG_SELECTION', 'Select 1 to 10 components for an org dependency check.')
  }
  const warnings = new Set(['Salesforce’s beta Tooling API dependency query excludes reports. Missing references do not prove a component is unused.'])
  const checked: string[] = []
  const known: Selection = new Map()
  const pairs: Pair[] = []
  const budget = { queries: 32, rows: 5000 }
  for (const seed of seeds) {
    const match = await resolveSeed(org, seed, signal)
    if (match.id === undefined) {
      warnings.add(match.warning)
      continue
    }
    if (known.has(match.id)) throw new NimbaError('METADATA_ORG_AMBIGUOUS', 'Several local components match one org component. Select one package.')
    if ('note' in match && match.note) warnings.add(match.note)
    known.set(match.id, match.component)
    for (const incoming of [false, true]) {
      if (direction === (incoming ? 'uses' : 'used-by')) continue
      const before = budget.queries
      pairs.push(...await query(org, match.id, incoming, budget, signal))
      const extra = before - budget.queries
      if (extra) warnings.add(`Salesforce capped the ${incoming ? 'incoming' : 'outgoing'} references for ${seed.type} ${seed.name}. Nimba checked both sides of each split in ${extra} additional Tooling API queries.`)
    }
    checked.push(seed.id)
  }
  const references = await qualify(org, pairs, known, warnings, signal)
  return { references, checked, warnings: [...warnings] }
}
