import { stronglyConnectedComponents } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { sensitiveSource } from '../services/redact.js'
import { packagePath, readManifest } from './files.js'
import { aliases } from './impact.js'
import type { Entry, PackageCycle } from './query.js'

export type { PackageCycle } from './query.js'
type Edge = PackageCycle['edges'][number]
type Graph = Map<string, Map<string, Edge>>

const dependency = z.object({
  package: z.string().min(1).optional(),
  packageId: z.string().min(1).optional(),
  subscriberPackageVersionId: z.string().min(1).nullish(),
})
const declarations = z.object({
  packageDirectories: z.array(z.object({ path: z.string(), dependencies: z.array(dependency).default([]) })),
  packageAliases: z.record(z.string(), z.string()).default({}),
})
const invalid = () => new NimbaError('METADATA_DEPENDENCIES', 'Check package names, aliases and dependencies in sfdx-project.json.')
const id = /^(?:0Ho|04t)[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/
const versionSuffix = /@\d+(?:\.\d+){0,3}(?:-(?:\d+|LATEST|RELEASED)|\.(?:LATEST|RELEASED))?$/

function resolver(graph: Graph, aliases: Record<string, string>) {
  // The version ID alone doesn't identify a local package. Only use its declared alias.
  const owners = new Map<string, Set<string>>()
  function local(name: string) {
    if (graph.has(name)) return name
    const base = name.replace(versionSuffix, '')
    return graph.has(base) ? base : undefined
  }
  for (const [alias, value] of Object.entries(aliases)) {
    const owner = local(alias)
    if (!owner || !id.test(value)) continue
    const key = value.slice(0, 15)
    const matches = owners.get(key) ?? new Set()
    matches.add(owner)
    owners.set(key, matches)
  }
  return (reference: string) => {
    const direct = local(reference)
    if (direct) return direct
    const value = Object.hasOwn(aliases, reference) ? aliases[reference]! : reference
    if (!id.test(value)) return
    const matches = owners.get(value.slice(0, 15))
    return matches?.size === 1 ? matches.values().next().value : undefined
  }
}

async function declared(directory: string): Promise<Graph> {
  const { raw, packages } = await readManifest(directory).catch(() => { throw invalid() })
  const parsed = declarations.safeParse(raw)
  if (!parsed.success) throw invalid()
  const graph: Graph = new Map()
  for (const name of packages.values()) {
    if (graph.has(name)) throw invalid()
    graph.set(name, new Map())
  }
  const resolve = resolver(graph, parsed.data.packageAliases)
  for (const entry of parsed.data.packageDirectories) {
    const from = packages.get(packagePath(entry.path))!
    for (const dep of entry.dependencies) {
      const reference = dep.subscriberPackageVersionId ?? dep.package ?? dep.packageId
      if (!reference || (!dep.subscriberPackageVersionId && dep.package && dep.packageId)) throw invalid()
      const to = resolve(reference)
      if (!to) continue
      if (sensitiveSource(reference.replace(versionSuffix, '')) || /[\p{Cc}\p{Cf}]/u.test(reference)) throw invalid()
      graph.get(from)!.set(to, { from, to, kind: 'declared', path: 'sfdx-project.json', reference })
    }
  }
  return graph
}

function infer(graph: Graph, entries: Entry[], signal?: AbortSignal) {
  const names = aliases(entries)
  for (const entry of entries) {
    throwIfCancelled(signal)
    const from = entry.item.package
    if (!from || !graph.has(from)) throw invalid()
    const edges = graph.get(from)!
    for (const reference of entry.references) {
      const hits = names.get(reference.toLowerCase())
      if (hits?.length !== 1) continue
      const to = entries[Number(hits[0])]!.item.package
      if (!to || from === to || edges.has(to)) continue
      const path = entry.referencePaths?.get(reference) ?? entry.item.paths[0]
      if (!path) throw invalid()
      edges.set(to, { from, to, kind: 'inferred', path, reference })
    }
  }
}

// Components are sets. Follow real edges back to the first member before presenting a path.
function witness(group: string[], graph: Graph, adjacent: Map<string, string[]>): Edge[] {
  const members = new Set(group)
  const start = group[0]!
  const pending = [start]
  const prior = new Map<string, Edge>()
  for (const from of pending) {
    for (const to of adjacent.get(from)!) {
      if (!members.has(to) || prior.has(to) || (from === to && group.length > 1)) continue
      const edge = graph.get(from)!.get(to)!
      if (to === start) {
        const path = [edge]
        for (let at = from; at !== start; at = prior.get(at)!.from) path.push(prior.get(at)!)
        return path.reverse()
      }
      prior.set(to, edge)
      pending.push(to)
    }
  }
  throw invalid()
}

/** One closed chain of direct dependencies per group of mutually dependent packages. */
export async function cycles(directory: string, entries: Entry[], limit: number,
  signal?: AbortSignal): Promise<{ cycles: PackageCycle[]; truncated: boolean }> {
  throwIfCancelled(signal)
  const graph = await declared(directory)
  throwIfCancelled(signal)
  infer(graph, entries, signal)
  const adjacent = new Map([...graph].map(([name, edges]) => [name, [...edges.keys()].sort()]))
  const groups = stronglyConnectedComponents(adjacent)
    .filter(group => group.length > 1 || graph.get(group[0]!)!.has(group[0]!))
    .map(group => group.sort())
    .sort((a, b) => a[0]! < b[0]! ? -1 : 1)
  return {
    cycles: groups.slice(0, limit).map(packages => ({ packages, edges: witness(packages, graph, adjacent) })),
    truncated: groups.length > limit,
  }
}
