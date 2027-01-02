import type { Graph, OrgComparison, OrgComponent, OrgEvidence, OrgReference, Vertex } from './report.js'

function identity(item: OrgComponent) {
  const type = item.type === 'StandardEntity' ? 'CustomObject' : item.type
  return JSON.stringify([item.namespace ?? '', type, item.name, item.active === false ? String(item.version) : ''].map(part => part.toLowerCase()))
}

const key = ({ from, to }: OrgReference) => identity(from) + identity(to)
const component = (node: Vertex) => ({ type: node.type, name: node.name })

/** Tooling describes a component pair. Keep each local line, without inventing lines for remote evidence. */
export function reconcile(graph: Graph, evidence: OrgEvidence, direction: 'uses' | 'used-by' | 'both',
  namespace?: string | null): OrgComparison {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const counts = new Map<string, number>()
  for (const node of graph.nodes) {
    const id = identity(node)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const checked = new Set(evidence.checked)
  const warnings = new Set(evidence.warnings)
  if (namespace) warnings.add('Namespaced org components stay separate from unqualified local names. Check package ownership before assuming a mismatch.')
  const observed = new Map<string, OrgReference>()
  const inactive: OrgReference[] = []
  for (const pair of evidence.references) {
    if ([pair.from, pair.to].some(item => item.active === false && typeof item.version === 'number')) inactive.push(pair)
    else observed.set(key(pair), pair)
  }
  const local = new Map<string, OrgReference>()
  for (const edge of graph.edges) {
    if (edge.resolution === 'unresolved' && checked.has(edge.from) && direction !== 'used-by' && edge.targetType === 'CustomObject') {
      const pair = { from: component(nodes.get(edge.from)!), to: { name: edge.reference, type: 'StandardEntity' } }
      const remote = observed.get(key(pair))
      if (remote?.to.type === 'StandardEntity') local.set(key(pair), remote)
    }
    if (!edge.to || edge.resolution !== 'resolved') continue
    if (!(direction !== 'used-by' && checked.has(edge.from)) && !(direction !== 'uses' && checked.has(edge.to))) continue
    const pair = { from: component(nodes.get(edge.from)!), to: component(nodes.get(edge.to)!) }
    if ([pair.from, pair.to].some(endpoint => counts.get(identity(endpoint)) !== 1)) {
      warnings.add('Duplicate local API names cannot be matched to a single org component.')
      continue
    }
    local.set(key(pair), pair)
  }
  const matched: OrgReference[] = []
  const sourceOnly: OrgReference[] = []
  for (const [id, pair] of local) {
    const org = observed.get(id)
    if (org) {
      matched.push(org)
      observed.delete(id)
    } else sourceOnly.push(pair)
  }
  return { checked: [...checked], matched, sourceOnly, orgOnly: [...observed.values()], inactive, warnings: [...warnings] }
}
