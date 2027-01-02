import { stronglyConnectedComponents } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'

type Edges = Map<string, string[]>

// All members of a cycle reach the same external components. A depth bound
// makes the entry point significant, so in that case keep each member separate.
function components(edges: Edges, depth?: number) {
  const groups = depth === undefined ? stronglyConnectedComponents(edges) : [...edges.keys()].map(id => [id])
  const owner = new Map<string, number>()
  for (const [index, group] of groups.entries()) for (const id of group) owner.set(id, index)
  return groups.map((members, i) => {
    const targets = new Set<number>()
    for (const id of members) for (const target of edges.get(id)!) targets.add(owner.get(target)!)
    targets.delete(i)
    const peers = members.length - 1
    return { members, targets, dependents: peers, dependencies: peers }
  })
}

// Count each reachable pair in both directions at once. Reuse the visitation
// array so sparse projects don't allocate a quadratic reachability table.
function reach(groups: ReturnType<typeof components>, depth = groups.length) {
  const seen = new Uint32Array(groups.length)
  let budget = 50_000_000
  for (const [i, source] of groups.entries()) {
    const queue = [i]
    seen[i] = i + 1
    let next = 0
    for (let level = 0; level < depth && next < queue.length; level++) {
      const end = queue.length
      while (next < end) {
        for (const j of groups[queue[next++]!]!.targets) {
          if (--budget < 0) {
            throw new NimbaError('METADATA_COUPLING_LIMIT', 'Too many dependency paths to count. Reduce the depth or narrow the source with .forceignore.')
          }
          if (seen[j] === i + 1) continue
          seen[j] = i + 1
          queue.push(j)
          source.dependencies += groups[j]!.members.length
          groups[j]!.dependents += source.members.length
        }
      }
    }
  }
}

export function coupling(edges: Edges, depth?: number) {
  const rows = Array.from({ length: edges.size }, () => ({ incoming: 0, outgoing: 0, dependents: 0, dependencies: 0 }))
  for (const [from, ids] of edges) {
    rows[Number(from)]!.outgoing = ids.length
    for (const id of ids) rows[Number(id)]!.incoming++
  }
  const groups = components(edges, depth)
  reach(groups, depth)
  for (const { members, dependents, dependencies } of groups) {
    for (const id of members) Object.assign(rows[Number(id)]!, { dependents, dependencies })
  }
  return rows
}
