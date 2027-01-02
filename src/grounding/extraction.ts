import { dependentKeys, stronglyConnectedComponents } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { writeManifest } from '../metadata/xml.js'
import { isApexBuiltin } from './apex-references.js'
import { witness } from './cycles.js'
import type { Extraction, Graph, Link, Vertex } from './report.js'

const access = new Set(['PermissionSet', 'PermissionSetGroup', 'Profile', 'CustomPermission', 'MutingPermissionSet',
  'SharingRules', 'RestrictionRule', 'Queue', 'Group', 'Role'])
const ui = new Set(['Layout', 'FlexiPage', 'CustomTab', 'CustomApplication', 'LightningComponentBundle', 'AuraDefinitionBundle',
  'ApexPage', 'ApexComponent', 'QuickAction', 'Report', 'Dashboard', 'ListView', 'WebLink'])
const custom = /__(?:c|mdt|e|x|b|kav|pc)(?:\.|$)/i
const standardObject = (node: Vertex) => node.type === 'CustomObject' && !custom.test(node.name)
const role = (node: Vertex) => access.has(node.type) ? 'access' : ui.has(node.type) ? 'ui' : 'consumers'

function manifest(nodes: Vertex[], apiVersion: string) {
  const members = new Map<string, Set<string>>()
  for (const { type, name } of nodes) {
    if (name.includes('*')) throw new NimbaError('METADATA_MANIFEST', 'Select individual metadata members without wildcards.')
    const names = members.get(type) ?? new Set()
    names.add(name)
    members.set(type, names)
  }
  return writeManifest(Object.fromEntries([...members.keys()].sort().map(type => [type, [...members.get(type)!]])), apiVersion)
}

function indexGraph(graph: Graph) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const edges = new Map<string, string[]>()
  for (const { from, to, resolution } of graph.edges) {
    if (resolution !== 'resolved') continue
    if (!nodes.has(from) || to === undefined || !nodes.has(to)) {
      throw new NimbaError('METADATA_GRAPH', 'Rebuild the dependency graph before planning an extraction.')
    }
    const targets = edges.get(from) ?? []
    targets.push(to)
    edges.set(from, targets)
  }
  return { nodes, edges }
}

type Index = ReturnType<typeof indexGraph>

function partition(graph: Graph, { nodes, edges }: Index, seeds: Set<string>) {
  const owners = new Set([...seeds].map(id => nodes.get(id)!.package))
  const local = new Set(seeds)
  for (const id of local) {
    for (const target of edges.get(id) ?? []) {
      if (owners.has(nodes.get(target)!.package)) local.add(target)
    }
  }
  // Access, page and test references need review but do not establish domain ownership.
  const shared = new Set<string>()
  for (const id of local) if (!seeds.has(id) && standardObject(nodes.get(id)!)) shared.add(id)
  for (const { from, to, resolution, kind } of graph.edges) {
    if (resolution !== 'resolved' || to === undefined || !local.has(to) || local.has(from) || seeds.has(to)) continue
    if (role(nodes.get(from)!) === 'consumers' && kind !== 'test') shared.add(to)
  }
  for (const id of shared) {
    for (const target of edges.get(id) ?? []) if (local.has(target) && !seeds.has(target)) shared.add(target)
  }
  const move = new Set([...local].filter(id => !shared.has(id)))
  const external = new Set<string>()
  for (const id of move) {
    for (const target of edges.get(id) ?? []) if (!local.has(target)) external.add(target)
  }
  return { move, shared, external }
}

function incoming({ nodes, edges }: Index, move: Set<string>) {
  // One synthetic target gives all seeds the same distance in the reverse traversal.
  const root = ''
  const links = new Map<string, string[]>()
  for (const id of nodes.keys()) links.set(':' + id, move.has(id) ? [root] : (edges.get(id) ?? []).map(key => ':' + key))
  const groups: Pick<Extraction, 'access' | 'ui' | 'consumers'> = { access: [], ui: [], consumers: [] }
  for (const key of dependentKeys(root, links, nodes.size)) {
    const id = key.slice(1)
    if (!move.has(id)) groups[role(nodes.get(id)!)].push(id)
  }
  return groups
}

function packageCycle(links: Link[], { nodes }: Index, move: Set<string>) {
  const owner = (id: string) => move.has(id) ? '' : ':' + nodes.get(id)!.package
  type Step = { from: string; to: string; path: string; line: number; reference: string }
  const packages = new Map<string, Map<string, Step>>()
  for (const edge of links) {
    if (edge.resolution !== 'resolved' || edge.to === undefined) continue
    const from = owner(edge.from)
    const to = owner(edge.to)
    // A field on Account needs the platform object, not another package's Account customizations.
    if (from === to || standardObject(nodes.get(edge.to)!)) continue
    const dependencies = packages.get(from) ?? new Map<string, Step>()
    if (!dependencies.has(to)) dependencies.set(to, { from, to, path: edge.path, line: edge.line, reference: edge.reference })
    packages.set(from, dependencies)
  }
  const adjacency = new Map([...packages].map(([key, targets]) => [key, [...targets.keys()].sort()]))
  const cycle = stronglyConnectedComponents(adjacency).find(group => group.length > 1 && group.includes(''))
  if (!cycle) return
  const chain = witness(cycle.sort(), packages, adjacency)
  const steps = chain.map(({ to, path, line, reference }) =>
    `${to.slice(1) || 'proposed package'} (${path}:${line} references ${reference})`)
  return 'Static references suggest a package cycle after extraction. Proposed package → ' + steps.join(' → ') + '.'
}

function issue(edge: Link, move: Set<string>) {
  const involved = move.has(edge.from)
  const at = edge.path + ':' + edge.line
  if (edge.resolution === 'ambiguous' && (involved || edge.candidates?.some(id => move.has(id)))) {
    return `Identify which component ${edge.reference} refers to at ${at}.`
  }
  if (!involved) return
  if (edge.resolution === 'dynamic') return `Check the runtime target of ${edge.reference} at ${at}.`
  const name = edge.reference.split('.').at(-1)!
  if (edge.resolution === 'unresolved' && (custom.test(name) ||
    (edge.targetType && !['CustomObject', 'CustomField'].includes(edge.targetType)
      && !(edge.targetType === 'ApexClass' && isApexBuiltin(name))))) {
    return `Locate ${edge.reference} referenced at ${at} or confirm which package provides it.`
  }
}

function blockers(graph: Graph, index: Index, move: Set<string>) {
  const issues = new Set<string>()
  const cycle = packageCycle(graph.edges, index, move)
  if (cycle) issues.add(cycle)
  const paths = new Set<string>()
  for (const id of move) for (const path of index.nodes.get(id)!.paths) paths.add(path)
  for (const node of graph.nodes) {
    if (move.has(node.id)) continue
    for (const path of node.paths) {
      if (paths.has(path)) issues.add(`Split ${path} before moving only some of its components.`)
    }
  }
  for (const edge of graph.edges) {
    const message = issue(edge, move)
    if (message) issues.add(message)
  }
  return [...issues].sort()
}

export function extraction(graph: Graph, seeds: string[], apiVersion: string): Extraction {
  const index = indexGraph(graph)
  if (!seeds.length || seeds.some(id => !index.nodes.has(id))) {
    throw new NimbaError('METADATA_SEED', 'Select at least one component from the current project.')
  }
  const { move, shared, external } = partition(graph, index, new Set(seeds))
  return {
    move: [...move], shared: [...shared], external: [...external], ...incoming(index, move),
    blockers: blockers(graph, index, move),
    manifest: manifest([...move].map(id => index.nodes.get(id)!), apiVersion),
  }
}
