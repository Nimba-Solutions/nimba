import { createHash } from 'node:crypto'
import { Script } from 'node:vm'
import { expect, it } from 'vitest'
import { connections } from '../src/cli/dependency-explorer.js'
import { dependencyView } from '../src/cli/dependency-view.js'
import type { DependencyReport, Link } from '../src/grounding/report.js'

const node = { id: 'a', type: 'ApexClass', name: 'ShiftController', package: 'Volunteer', paths: ['classes/ShiftController.cls'] }
const field = { ...node, id: 'b', type: 'CustomField', name: 'Shift__c.Days__c', paths: [] }
const source: Link = { from: 'a', to: 'b', kind: 'reads', line: 6, path: node.paths[0]!, reference: field.name, resolution: 'resolved' }
const report: DependencyReport = { scope: 'dependencies', nodes: [node, field], seeds: ['a'], edges: [source], truncated: false }

it('keeps hostile package names and paths inert, with a fixed offline script and no markup sinks', () => {
  const attack = '</script><script>alert(1)</script><img src=https://example.invalid>'
  const hostile = { ...report, nodes: [{ ...node, package: attack, name: attack, paths: [attack] }], truncated: true }
  const html = dependencyView(hostile)
  expect(html).not.toContain(attack)
  expect(html.match(/<script\b/g)).toHaveLength(2)
  const data = html.match(/id="data">([^<]+)<\/script>/)![1]!
  expect(JSON.parse(data)).toEqual(hostile)
  const script = html.match(/<script>([\s\S]+)<\/script>/)![1]!
  expect(() => new Script(script)).not.toThrow()
  expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write|fetch\(|__vite_ssr_import/)
  expect(dependencyView(report)).toContain(script)
  const digest = createHash('sha256').update(script.replace(/\r\n?/g, '\n')).digest('base64')
  expect(html).toContain("script-src 'sha256-" + digest + "'")
  expect(html).toContain("default-src 'none'")
})

it('preserves all line evidence by direction, even for ambiguous incoming candidates', () => {
  const nodes = new Map(report.nodes.map(item => [item.id, item]))
  const ambiguous: Link = { ...source, to: undefined, candidates: ['b', 'c'], resolution: 'ambiguous' }
  const reverse: Link = { ...source, from: 'b', to: 'a', kind: 'writes' }
  const edges = [source, { ...source, line: 21 }, ambiguous, reverse]
  const incoming = connections(edges, nodes, 'b', 'reads', '')
  expect(incoming).toHaveLength(2)
  expect(incoming[0]?.edges.map(edge => edge.line)).toEqual([6, 21])
  expect(incoming[1]).toEqual({ incoming: true, node, edges: [ambiguous] })
  expect(connections(edges, nodes, 'a', '', 'ambiguous')).toEqual([{ incoming: false, edges: [ambiguous] }])
  expect(connections(edges, nodes, 'b', 'writes', '')).toEqual([{ incoming: false, node, edges: [reverse] }])
  expect(connections(edges, nodes, 'd', '', '')).toEqual([])
})

it('keeps every connection searchable without rendering a static SVG element per edge', () => {
  const edges = Array.from({ length: 5000 }, (_, i) => ({ ...source, to: String(i), line: i + 1 }))
  const html = dependencyView({ ...report, edges })
  expect(html).toContain('"line":5000')
  expect(html.match(/<g /g)).toHaveLength(1)
  expect(connections(edges, new Map(), 'a', '', '')).toHaveLength(edges.length)
})

it('includes every extraction group and blocker without embedding the draft manifest', () => {
  const blockers = Array.from({ length: 103 }, (_, i) => 'Check <component> ' + i)
  const plan = { move: ['a'], shared: ['b'], consumers: [], access: [], ui: [], external: [], blockers }
  const html = dependencyView({ ...report, plan: { ...plan, manifest: '<privateManifest/>' } })
  expect(html).not.toContain('privateManifest')
  expect(html).not.toContain('<component>')
  const data = html.match(/id="data">([^<]+)<\/script>/)![1]!
  expect(JSON.parse(data).plan).toEqual(plan)
})
