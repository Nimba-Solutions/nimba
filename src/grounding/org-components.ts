import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import type { OrgComponent, Vertex } from './report.js'

const identifier = /^[A-Za-z][A-Za-z0-9_]{0,254}$/
export const componentId = /^[a-zA-Z0-9]{18}$/
const page = z.object({
  done: z.literal(true), totalSize: z.int().nonnegative(), records: z.array(z.unknown()), nextRecordsUrl: z.nullish(z.never()),
})

/** MetadataComponentDependency does not support queryMore. Inspect the raw page before trusting any rows. */
export async function tooling(org: Org, soql: string, signal?: AbortSignal) {
  throwIfCancelled(signal)
  const url = '/services/data/v' + org.connection.version + '/tooling/query?q=' + encodeURIComponent(soql)
  const result = await org.connection.request(url)
  throwIfCancelled(signal)
  const response = page.safeParse(result)
  if (!response.success || response.data.totalSize !== response.data.records.length || response.data.totalSize >= 2000) {
    throw new NimbaError('METADATA_ORG_LIMIT', 'Salesforce returned an incomplete result or reached the 2,000-row limit. Check one component and direction at a time.')
  }
  return response.data.records
}

const customName = /^(?:([A-Za-z]\w*?)__)?([A-Za-z]\w*?)__c$/i
type Selector = {
  type: string
  column: 'Name' | 'DeveloperName'
  name: string
  namespace: string | null
  parent?: string
}

function selector(seed: Vertex, namespace: string | null): Selector | undefined {
  const { type, name } = seed
  if (type === 'ApexClass' || type === 'ApexTrigger' || type === 'LightningComponentBundle') {
    if (!identifier.test(name)) return
    return { type, column: type === 'LightningComponentBundle' ? 'DeveloperName' : 'Name', name, namespace }
  }
  if (type !== 'CustomField' && type !== 'CustomObject') return
  const parts = name.split('.')
  if (parts.length !== (type === 'CustomField' ? 2 : 1) || !parts.every(part => identifier.test(part))) return
  const match = customName.exec(parts.at(-1)!)
  if (!match) return
  let parent = parts.length > 1 ? parts[0] : undefined
  // A field can belong to a different namespace than its parent object.
  if (parent && namespace && !customName.exec(parent)?.[1] && /__c$/i.test(parent)) parent = namespace + '__' + parent
  return { type, column: 'DeveloperName', name: match[2]!, namespace: match[1] ?? namespace, parent }
}

const entity = z.object({ QualifiedApiName: z.string().regex(identifier) })
const identity = z.object({
  Id: z.string().regex(componentId), NamespacePrefix: z.string().regex(identifier).nullable(),
  Name: z.string().optional(), DeveloperName: z.string().optional(), EntityDefinition: entity.optional(),
})

export async function resolveSeed(org: Org, seed: Vertex, signal?: AbortSignal) {
  const target = selector(seed, org.namespace)
  if (!target) return { warning: `No supported org lookup for ${seed.type} ${seed.name}.` }
  const { type, column, name, namespace, parent } = target
  const object = parent ? ', EntityDefinition.QualifiedApiName' : ''
  const where = parent ? ' AND EntityDefinition.QualifiedApiName = ' + quote(parent) : ''
  const rows = await tooling(org, `SELECT Id, ${column}, NamespacePrefix${object} FROM ${type} WHERE ${column} = ${quote(name)}` +
    ` AND NamespacePrefix = ${namespace ? quote(namespace) : 'null'}${where} LIMIT 2`, signal)
  const parsed = identity.safeParse(rows[0])
  if (rows.length !== 1 || !parsed.success || parsed.data[column]?.toLowerCase() !== name.toLowerCase()
    || parsed.data.NamespacePrefix !== namespace || parsed.data.EntityDefinition?.QualifiedApiName !== parent) {
    return { warning: `Could not identify one visible ${type} named ${seed.name} in this org.` }
  }
  const component: OrgComponent = { type, name: seed.name, ...namespace && { namespace } }
  return { id: parsed.data.Id, component }
}

const field = identity.extend({ DeveloperName: z.string().regex(identifier), EntityDefinition: entity })

/** Dependency rows carry the bare field name. Qualify it only when its ID identifies the object. */
export async function fieldNames(org: Org, ids: string[], signal?: AbortSignal) {
  const names = new Map<string, OrgComponent>()
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100)
    const rows = await tooling(org, 'SELECT Id, DeveloperName, NamespacePrefix, EntityDefinition.QualifiedApiName ' +
      'FROM CustomField WHERE Id IN (' + quoteAll(batch) + ')', signal)
    for (const row of rows) {
      const result = field.safeParse(row)
      if (!result.success || !batch.includes(result.data.Id) || names.has(result.data.Id)) {
        throw new NimbaError('METADATA_ORG_FIELD', 'Salesforce returned an unexpected field identity. Check access to the selected fields.')
      }
      const { Id, DeveloperName, NamespacePrefix, EntityDefinition } = result.data
      const parent = EntityDefinition.QualifiedApiName
      const local = org.namespace && parent.startsWith(org.namespace + '__') ? parent.slice(org.namespace.length + 2) : parent
      names.set(Id, { type: 'CustomField', name: local + '.' + DeveloperName + '__c', ...NamespacePrefix && { namespace: NamespacePrefix } })
    }
  }
  return names
}
