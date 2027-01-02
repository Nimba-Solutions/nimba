import { dependentKeys } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { reconcile } from './reconcile.js'
import { extraction } from './extraction.js'
import { readManifest } from './files.js'
import { aliases } from './impact.js'
import type { Entry, MetadataRequest } from './query.js'
import type { DependencyReport, Graph, Link, Vertex, ScanCoverage } from './report.js'

type Request = Extract<MetadataRequest, { components: string[] }>
function graphOf(entries: Entry[], signal?: AbortSignal): Graph {
  const nodes = entries.map(({ item: { name, type, paths, package: owner } }, i) =>
    ({ id: String(i), name, type, paths, package: owner! }))
  const resolve = aliases(entries)
  const edges: Link[] = []
  for (const [i, { evidence }] of entries.entries()) {
    signal?.throwIfAborted()
    const from = String(i)
    for (const fact of evidence) {
      const ids = resolve(fact)
      if (ids.length === 1) {
        if (ids[0] !== from) edges.push({ ...fact, from, resolution: 'resolved', to: ids[0] })
      } else if (ids.length) edges.push({ ...fact, from, resolution: 'ambiguous', candidates: ids })
      else edges.push({ ...fact, from, resolution: fact.kind === 'dynamic' ? 'dynamic' : 'unresolved' })
    }
  }
  return { nodes, edges }
}

function select(nodes: Vertex[], request: Request) {
  const selected = new Set<string>()
  const eligible = nodes.filter(n => (!request.package || n.package === request.package) && (!request.type || n.type === request.type))
  for (const input of request.components) {
    const key = input.replaceAll('\\', '/').replace(/^\.\//, '')
    const folder = key.endsWith('/')
    const hits = eligible.filter(n => folder ? n.paths.some(p => p.startsWith(key)) :
      n.paths.includes(key) || n.name.toLowerCase() === key.toLowerCase())
    if (!hits.length) throw new NimbaError('METADATA_MISSING', 'No component matched ' + input + '. Check the API name or folder in metadata search.')
    if (!folder && hits.length > 1 && !hits.every(n => n.paths.includes(key))) {
      throw new NimbaError('METADATA_AMBIGUOUS', 'Specify type and package to identify ' + input + '.')
    }
    for (const hit of hits) selected.add(hit.id)
  }
  return [...selected]
}

// Follow each direction independently. Switching direction midway would include unrelated siblings.
function roots(edges: Link[], seeds: string[], depth: number, outgoing: boolean) {
  if (depth === 1) return new Set(seeds)
  const graph = new Map<string, string[]>()
  const add = (a: string, b: string) => {
    const row = graph.get(a) ?? []
    row.push(b)
    graph.set(a, row)
  }
  for (const { from, to } of edges) if (to) outgoing ? add(to, from) : add(from, to)
  for (const seed of seeds) add(seed, 'selection')
  return new Set(dependentKeys('selection', graph, depth))
}

function trace(edges: Link[], seeds: string[], { direction, depth = 1 }: Request) {
  const uses = direction === 'used-by' ? undefined : roots(edges, seeds, depth, true)
  const incoming = direction === 'uses' ? undefined : roots(edges, seeds, depth, false)
  return edges.filter(e => uses?.has(e.from) || (e.to && incoming?.has(e.to)) || e.candidates?.some(id => incoming?.has(id)))
}

async function version(directory: string) {
  const { raw } = await readManifest(directory)
  const config = z.object({ sourceApiVersion: z.union([z.string(), z.number().int()]) }).safeParse(raw)
  const value = config.success ? config.data.sourceApiVersion : ''
  if (!/^\d{2,3}(?:\.0)?$/.test(String(value))) {
    throw new NimbaError('METADATA_VERSION', 'Set sourceApiVersion in sfdx-project.json before generating a draft manifest.')
  }
  return Number(value).toFixed(1)
}

async function compare(org: Org | undefined, graph: Graph, seeds: string[], request: Request, signal?: AbortSignal) {
  if (!org) throw new NimbaError('METADATA_ORG', 'Connect the selected org before comparing dependencies.')
  if (seeds.length > 10) throw new NimbaError('METADATA_SCOPE', 'Select up to ten components for an org comparison.')
  const { orgDependencies } = await import('./org-dependencies.js')
  const direction = request.direction ?? 'both'
  const evidence = await orgDependencies(org, seeds.map(id => graph.nodes[Number(id)]!), direction, signal)
  return reconcile(graph, evidence, direction, org.namespace)
}

export async function dependencies(directory: string, entries: Entry[], request: Request,
  coverage: ScanCoverage, org?: Org, signal?: AbortSignal): Promise<DependencyReport> {
  const graph = graphOf(entries, signal)
  const seeds = select(graph.nodes, request)
  const plan = request.plan ? extraction(graph, seeds, await version(directory)) : undefined
  const comparison = request.org ? await compare(org, graph, seeds, request, signal) : undefined
  if (plan && request.org && org) {
    const { prerequisites } = await import('./destination.js')
    plan.prerequisites = await prerequisites(org, graph, plan, signal)
    const review = plan.prerequisites.filter(item => item.state !== 'present')
    if (review.length) plan.blockers.push('Verify destination prerequisites · ' + review.length)
  }
  if (plan && comparison?.orgOnly.length) {
    plan.blockers.push('Review references found only in the org · ' + comparison.orgOnly.length)
  }
  if (plan && coverage.fallback.length) plan.blockers.push('Review files that could not be fully parsed before relying on this plan.')
  const ids = new Set(seeds)
  if (plan) {
    for (const list of [plan.move, plan.shared, plan.external, plan.consumers, plan.access, plan.ui]) {
      for (const id of list) ids.add(id)
    }
  }
  const moved = new Set(plan?.move)
  const edges = plan ? graph.edges.filter(e => moved.has(e.from) || (ids.has(e.from) && e.to && ids.has(e.to)) ||
    e.candidates?.some(id => moved.has(id))) : trace(graph.edges, seeds, request)
  for (const e of edges) {
    ids.add(e.from)
    if (e.to) ids.add(e.to)
    for (const id of e.candidates ?? []) ids.add(id)
  }
  signal?.throwIfAborted()
  const nodes = graph.nodes.filter(n => ids.has(n.id))
  const report: DependencyReport = { scope: 'dependencies', seeds, nodes, edges, truncated: false, plan, comparison, coverage }
  if (Buffer.byteLength(JSON.stringify(report)) > 6 * 1024 * 1024) {
    throw new NimbaError('METADATA_SIZE', 'Select fewer components to keep the dependency report under 6 MiB.')
  }
  return report
}
