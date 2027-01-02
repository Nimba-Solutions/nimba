import { dependentKeys } from '@db-lyon/flowkit'
import { impactGraph, target } from './impact.js'
import { coupling } from './coupling.js'
import type { Entry, Hotspots, Step, TestSelection } from './query.js'

type Options = { type?: string; package?: string; limit?: number; depth?: number }
type Graph = ReturnType<typeof impactGraph>

function certain({ edges, reasons }: Graph) {
  const result = new Map<string, string[]>()
  for (const [from, ids] of edges) {
    result.set(from, ids.filter(to => !reasons.get(from)!.get(to)!.ambiguous))
  }
  return result
}

// Breadth-first visits include all nearer nodes before any of their callers.
function routes(edges: Graph['edges'], seeds: Set<string>, depth: number) {
  const graph = new Map(edges)
  for (const id of seeds) graph.set(id, ['selection'])
  const routes = new Map<string, { length: number; via?: string }>()
  for (const id of dependentKeys('selection', graph, depth + 1)) {
    if (seeds.has(id)) {
      routes.set(id, { length: 0 })
      continue
    }
    let best = Infinity
    for (const via of edges.get(id)!) {
      const next = routes.get(via)
      if (!next || next.length >= best) continue
      best = next.length
      routes.set(id, { length: best + 1, via })
    }
  }
  return routes
}

function explain(entries: Entry[], reasons: Graph['reasons'], via: ReturnType<typeof routes>, id: string) {
  const chain: Step[] = []
  while (true) {
    const next = via.get(id)!.via
    if (!next) return chain
    const { kind, line, path, ambiguous, activation } = reasons.get(id)!.get(next)!
    chain.push({
      from: entries[Number(id)]!.item.name, to: entries[Number(next)]!.item.name,
      kind, path, line, possible: ambiguous,
      ...activation && { operation: activation.operation, object: activation.object },
    })
    id = next
  }
}

export function impactedTests(entries: Entry[], request: Options & { tests: string[] }): TestSelection {
  const seeds = new Set(request.tests.map(name => String(entries.indexOf(target(entries, { ...request, name })))))
  return testsFrom(entries, seeds, request)
}

export function testsFrom(entries: Entry[], seeds: Set<string>, request: Options): TestSelection {
  const { depth = entries.length, limit = 10 } = request
  const graph = impactGraph(entries)
  const resolved = routes(certain(graph), seeds, depth)
  const all = routes(graph.edges, seeds, depth)
  const selected = [...all.keys()].filter(id => entries[Number(id)]!.testClass)
  // A longer static path gives stronger evidence than a shortcut through a trigger.
  const preferred = (id: string) => resolved.has(id) ? resolved : all
  selected.sort((a, b) => Number(resolved.has(b)) - Number(resolved.has(a)) ||
    preferred(a).get(a)!.length - preferred(b).get(b)!.length ||
    entries[Number(a)]!.item.name.localeCompare(entries[Number(b)]!.item.name))
  const items = selected.slice(0, limit).map(id => ({
    ...entries[Number(id)]!.item, possible: !resolved.has(id),
    chain: explain(entries, graph.reasons, preferred(id), id),
  }))
  return {
    scope: 'impacted-tests', targets: [...seeds].map(id => entries[Number(id)]!.item),
    items, total: selected.length, truncated: selected.length > limit,
  }
}

export function hotspots(entries: Entry[], request: Options & { hotspots: boolean }): Hotspots {
  const { depth, limit = 10 } = request
  const graph = impactGraph(entries)
  const all = coupling(graph.edges, depth)
  const direct = certain(graph)
  const hasPossible = [...direct].some(([id, ids]) => ids.length !== graph.edges.get(id)!.length)
  const resolved = hasPossible ? coupling(direct, depth) : all
  const rows: Hotspots['items'] = []
  for (const [i, { item }] of entries.entries()) {
    if (request.type && request.type !== item.type || request.package && request.package !== item.package) continue
    const counts = all[i]!
    if (!counts.incoming && !counts.outgoing) continue
    rows.push({
      ...item, ...counts, score: counts.dependents * counts.dependencies,
      possibleDependents: counts.dependents - resolved[i]!.dependents,
      possibleDependencies: counts.dependencies - resolved[i]!.dependencies,
    })
  }
  rows.sort((a, b) => b.score - a.score || b.dependents + b.dependencies - a.dependents - a.dependencies ||
    a.name.localeCompare(b.name))
  return { scope: 'coupling-hotspots', items: rows.slice(0, limit), total: rows.length, truncated: rows.length > limit }
}
