import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { sensitiveSource } from '../services/redact.js'
import { componentId, fieldNames, flowNames, resolveSeed, tooling } from './org-components.js'
import type { OrgComponent, OrgEvidence, OrgReference, Vertex } from './report.js'

const names = ['Id', 'Type', 'Name', 'Namespace']
const columns = ['', 'Ref'].flatMap(prefix => names.map(field => prefix + 'MetadataComponent' + field)).join(', ')
const label = z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u).refine(value => !sensitiveSource(value))
const endpoint = z.object({
  id: z.string().min(1).max(255).nullable(), name: label, type: label, namespace: label.nullable(),
})
type Endpoint = z.infer<typeof endpoint>
type Pair = { from: Endpoint; to: Endpoint }
type Selection = Map<string, OrgComponent>

function invalid() {
  return new NimbaError('METADATA_ORG_REFERENCE', 'Salesforce returned an incomplete or unrelated dependency. Check access to the selected component.')
}

function read(row: unknown, prefix: 'MetadataComponent' | 'RefMetadataComponent'): Endpoint {
  const data = z.record(z.string(), z.unknown()).safeParse(row)
  if (!data.success) throw invalid()
  const values = data.data
  const result = endpoint.safeParse({
    id: values[prefix + 'Id'], name: values[prefix + 'Name'], type: values[prefix + 'Type'],
    namespace: values[prefix + 'Namespace'],
  })
  if (!result.success) throw invalid()
  return result.data
}

async function query(org: Org, id: string, incoming: boolean, signal?: AbortSignal) {
  const filter = incoming ? 'RefMetadataComponentId' : 'MetadataComponentId'
  const rows = await tooling(org, `SELECT ${columns} FROM MetadataComponentDependency WHERE ${filter} = ${quote(id)}`, signal)
  return rows.map(row => {
    const from = read(row, 'MetadataComponent')
    const to = read(row, 'RefMetadataComponent')
    if ((incoming ? to : from).id !== id) throw invalid()
    return { from, to }
  })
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
  const warnings = new Set(['Salesforce’s beta dependency query excludes reports. Missing references do not prove a component is unused.'])
  const checked: string[] = []
  const known: Selection = new Map()
  const pairs: Pair[] = []
  for (const seed of seeds) {
    const match = await resolveSeed(org, seed, signal)
    if (match.id === undefined) {
      warnings.add(match.warning)
      continue
    }
    if (known.has(match.id)) throw new NimbaError('METADATA_ORG_AMBIGUOUS', 'Several local components match one org component. Select one package.')
    if ('note' in match && match.note) warnings.add(match.note)
    known.set(match.id, match.component)
    if (direction !== 'used-by') pairs.push(...await query(org, match.id, false, signal))
    if (direction !== 'uses') pairs.push(...await query(org, match.id, true, signal))
    if (pairs.length > 5000) throw new NimbaError('METADATA_ORG_LIMIT', 'More than 5,000 dependency rows matched. Select fewer components.')
    checked.push(seed.id)
  }
  const references = await qualify(org, pairs, known, warnings, signal)
  return { references, checked, warnings: [...warnings] }
}
