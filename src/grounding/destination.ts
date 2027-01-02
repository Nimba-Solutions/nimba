import type { Org } from '../salesforce/org.js'
import { listComponents } from '../metadata/metadata-api.js'
import { isApexBuiltin } from './apex-references.js'
import type { Graph, Extraction, Prerequisite } from './report.js'
import { NimbaError } from '../errors.js'

const listable = new Set(['CustomObject', 'CustomField', 'ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'Flow', 'LightningComponentBundle',
  'AuraDefinitionBundle', 'PermissionSet', 'CustomPermission', 'FlexiPage', 'GlobalValueSet', 'StaticResource',
  'Report', 'Dashboard', 'EmailTemplate', 'QuickAction', 'RecordType', 'ValidationRule', 'Layout', 'CustomTab'])
const key = (type: string, name: string) => type + ':' + name.toLowerCase()

// A component that is visible in an org can still require a declared package dependency.
function required(graph: Graph, plan: Pick<Extraction, 'move'>) {
  const move = new Set(plan.move)
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const rows = new Map<string, Prerequisite>()
  for (const edge of graph.edges) {
    if (!move.has(edge.from) || edge.to && move.has(edge.to)) continue
    if (edge.resolution === 'dynamic' || edge.resolution === 'ambiguous') continue
    const target = edge.to ? nodes.get(edge.to) : undefined
    const type = target?.type ?? edge.targetType
    const name = target?.name ?? edge.reference
    if (!type || type === 'Relationship' || type === 'ApexClass' && isApexBuiltin(name)) continue
    const id = key(type, name)
    if (!rows.has(id)) rows.set(id, { type, name, path: edge.path, line: edge.line, state: 'unknown',
      action: 'Confirm the API name and provider in the destination.' })
  }
  if (rows.size > 1000) throw new NimbaError('METADATA_SCOPE', 'Select fewer components to check up to 1,000 prerequisites.')
  return [...rows.values()]
}

function record(row: Prerequisite, found: boolean) {
  row.state = found ? 'present' : 'not-visible'
  row.action = found ? '' : 'Check access. If absent, include this component or install its provider.'
}

async function checkSchema(org: Org, rows: Prerequisite[], signal?: AbortSignal) {
  if (!rows.length) return
  const objects = new Map((await org.connection.describeGlobal()).sobjects.map(s => [s.name.toLowerCase(), s.name]))
  const fields = new Map<string, Set<string>>()
  for (const row of rows) {
    signal?.throwIfAborted()
    const parts = row.name.toLowerCase().split('.')
    if (parts.length !== (row.type === 'CustomObject' ? 1 : 2)) continue
    const object = objects.get(parts[0]!)
    if (!object || row.type === 'CustomObject') {
      record(row, !!object)
      continue
    }
    if (!fields.has(object)) {
      if (fields.size >= 50) throw new NimbaError('METADATA_SCOPE', 'Select fewer components to describe up to 50 objects.')
      const schema = await org.connection.describe(object)
      fields.set(object, new Set(schema.fields.map(f => f.name.toLowerCase())))
    }
    record(row, fields.get(object)!.has(parts[1]!))
  }
}

export async function prerequisites(org: Org, graph: Graph, plan: Pick<Extraction, 'move'>, signal?: AbortSignal) {
  const rows = required(graph, plan)
  signal?.throwIfAborted()
  await checkSchema(org, rows.filter(r => r.type === 'CustomField' || r.type === 'CustomObject'), signal)
  const groups = new Map<string, { type: string; folder?: string; items: Prerequisite[] }>()
  for (const row of rows) {
    if (!listable.has(row.type) || row.state === 'present') continue
    if (row.type === 'CustomField' || row.type === 'CustomObject') {
      if (!/__(?:c|mdt|e|x|b|kav)$/i.test(row.name)) {
        if (row.state === 'not-visible') row.action = 'Check object access, field permissions and enabled features.'
        continue
      }
      if (row.type === 'CustomField' && !row.name.includes('.')) continue
    }
    const folder = ['Report', 'Dashboard', 'EmailTemplate'].includes(row.type) ? row.name.split('/').slice(0, -1).join('/') : undefined
    if (folder === '') continue
    const id = key(row.type, folder ?? '')
    const group = groups.get(id) ?? { type: row.type, folder, items: [] }
    group.items.push(row)
    groups.set(id, group)
  }
  if (groups.size > 40) throw new NimbaError('METADATA_SCOPE', 'Select fewer types or folders to check destination prerequisites.')
  for (const { type, folder, items } of groups.values()) {
    signal?.throwIfAborted()
    const listed = await listComponents(org, [{ type, ...folder && { folder } }])
    const visible = new Set(listed.filter(item => item.type === type).map(item => item.name.toLowerCase()))
    for (const row of items) {
      if (visible.has(row.name.toLowerCase())) {
        const restricted = row.state === 'not-visible'
        record(row, true)
        if (restricted) row.action = 'Metadata exists but the connected user cannot see it in the record schema. Check permissions.'
      } else if (listed.length < 1000) record(row, false)
      else {
        row.state = 'unknown'
        row.action = 'The destination listing may be incomplete. Verify this component in Salesforce.'
      }
    }
  }
  signal?.throwIfAborted()
  return rows
}
