import { expect, it } from 'vitest'
import { reconcile } from '../src/grounding/reconcile.js'
import type { Graph, OrgEvidence, Vertex } from '../src/grounding/report.js'

function apex(id: string, name: string): Vertex {
  return { id, name, type: 'ApexClass', package: 'Sales', paths: [name + '.cls'] }
}

const [caller, service, helper] = [apex('1', 'Caller'), apex('2', 'Service'), apex('3', 'Helper')] as const
const graph: Graph = {
  nodes: [caller, service, helper],
  edges: [
    { from: '1', to: '2', kind: 'calls', resolution: 'resolved', reference: 'Service', path: 'Caller.cls', line: 3 },
    { from: '2', to: '3', kind: 'calls', resolution: 'resolved', reference: 'Helper', path: 'Service.cls', line: 8 },
    { from: '2', kind: 'reads', resolution: 'unresolved', reference: 'Account', targetType: 'CustomObject', path: 'Service.cls', line: 9 },
  ],
}
const remote = { type: 'ApexClass', name: 'Helper', namespace: 'other' }
const account = { type: 'StandardEntity', name: 'Account' }
const proof: OrgEvidence = {
  checked: ['2'], warnings: ['Beta'],
  references: [{ from: caller, to: service }, { from: service, to: remote }, { from: service, to: account }],
}

it('compares directed pairs, retaining namespace and standard entity identity', () => {
  const result = reconcile(graph, proof, 'both')
  expect(result.matched.map(p => p.to.name)).toEqual(['Service', 'Account'])
  expect(result.sourceOnly.map(p => p.to.name)).toEqual(['Helper'])
  expect(result.orgOnly.map(p => p.to.namespace)).toEqual(['other'])
  expect(result.warnings).toEqual(['Beta'])
})

it('keeps the active version on a match and separates inactive versions from drift', () => {
  const from = { ...caller, type: 'Flow' }
  const versions = [1, 2].map(version => ({ from: { ...from, version, active: version === 1 }, to: service }))
  const result = reconcile({ ...graph, nodes: [from, service, helper] }, { ...proof, references: versions }, 'used-by')
  expect(result.matched).toEqual([versions[0]])
  expect(result.inactive).toEqual([versions[1]])
  expect(result.orgOnly).toEqual([])
})

it('limits absence checks to the direct scope that was queried', () => {
  expect(reconcile(graph, { ...proof, references: [] }, 'uses').sourceOnly.map(p => p.to.name)).toEqual(['Helper'])
  expect(reconcile(graph, { ...proof, references: [] }, 'used-by').sourceOnly.map(p => p.from.name)).toEqual(['Caller'])
  expect(reconcile(graph, { ...proof, checked: [], references: [] }, 'both').sourceOnly).toEqual([])
})
