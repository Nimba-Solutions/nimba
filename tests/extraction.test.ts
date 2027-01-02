import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { extraction } from '../src/grounding/extraction.js'
import type { Link, Vertex } from '../src/grounding/report.js'
import { readManifest } from '../src/metadata/xml.js'

function node(id: string, type = 'ApexClass', owner = 'Desk', name = id): Vertex {
  return { id, type, name, package: owner, paths: [id + '.xml'] }
}
function link(from: string, to: string, kind: Link['kind'] = 'calls'): Link {
  return { from, to, reference: to, kind, resolution: 'resolved', line: 7, path: from + '.xml' }
}
function plan(nodes: Vertex[], edges: Link[], ...seeds: string[]) {
  return extraction({ nodes, edges }, seeds, '63.0')
}

it('moves a multi-component domain together and leaves shared prerequisites in place', () => {
  const nodes = ['Schedule', 'Cancel', 'DateCheck', 'Holiday', 'Audit', 'Clock', 'Other'].map(id => node(id))
  nodes.push(node('Notify', 'Flow', 'Notifications'), node('Mail', 'ApexClass', 'Notifications'))
  const edges = [
    link('Schedule', 'DateCheck'), link('Cancel', 'DateCheck'), link('DateCheck', 'Holiday'),
    link('Schedule', 'Audit'), link('Other', 'Audit'), link('Audit', 'Clock'),
    link('Cancel', 'Notify'), link('Notify', 'Mail'),
  ]
  const result = plan(nodes, edges, 'Schedule', 'Cancel')
  expect(result.move).toEqual(['Schedule', 'Cancel', 'DateCheck', 'Holiday'])
  expect(result.shared).toEqual(['Audit', 'Clock'])
  expect(result.external).toEqual(['Notify'])
  expect(result.consumers).toEqual([])
  expect(result.blockers).toEqual([])
  expect(readManifest(result.manifest)).toEqual({ ApexClass: ['Cancel', 'DateCheck', 'Holiday', 'Schedule'] })
})

it('keeps access and UI separate from downstream callers and the extraction manifest', () => {
  const result = plan([
    node('Manage'), node('Validate'), node('API'), node('Action', 'Flow'), node('Admin', 'Profile'),
    node('Coordinator', 'PermissionSet'), node('Console', 'FlexiPage'), node('Form', 'LightningComponentBundle'),
    node('ManageTest'),
  ], [
    link('Manage', 'Validate'), link('Coordinator', 'Validate', 'access'), link('Admin', 'Manage', 'access'),
    link('API', 'Manage'), link('Action', 'API'), link('Form', 'API'), link('Console', 'Form', 'ui'),
    link('ManageTest', 'Validate', 'test'),
  ], 'Manage')
  expect(result.move).toEqual(['Manage', 'Validate'])
  expect(result.consumers.sort()).toEqual(['API', 'Action', 'ManageTest'])
  expect(result.access.sort()).toEqual(['Admin', 'Coordinator'])
  expect(result.ui.sort()).toEqual(['Console', 'Form'])
  expect(result.blockers).toEqual([])
})

it('preserves internal cycles and flags cycles across packages, even without a component cycle', () => {
  const nodes = [node('A'), node('B'), node('C', 'Flow', 'Events'), node('D', 'ApexClass', 'Common')]
  const internal = [link('A', 'B'), link('B', 'A')]
  expect(plan(nodes, internal, 'A')).toMatchObject({ move: ['A', 'B'], blockers: [] })
  const edges = [...internal, link('B', 'C'), link('C', 'D'), link('D', 'A')]
  const cycle = plan(nodes, edges, 'A').blockers.join(' ')
  expect(cycle).toMatch(/Static references suggest.*cycle.*Events.*Common.*proposed package/)
  expect(cycle).toContain('B.xml:7 references C')
  expect(cycle).toContain('C.xml:7 references D')
  expect(cycle).toContain('D.xml:7 references A')
  const split = plan([node('A'), node('B'), node('C')], [link('A', 'B'), link('C', 'B'), link('C', 'A')], 'A')
  expect(split.blockers.join(' ')).toMatch(/cycle.*Desk/)
  expect(split.blockers.join(' ')).toContain('A.xml:7 references B')
  expect(split.blockers.join(' ')).toContain('C.xml:7 references A')
})

it('flags ambiguous incoming and outgoing edges without assuming which candidate matches', () => {
  const base = { kind: 'reads', resolution: 'ambiguous', line: 2, path: 'C.cls' } satisfies Partial<Link>
  const result = plan([node('A'), node('B'), node('C'), node('D')], [
    { ...base, from: 'C', candidates: ['A', 'B'], reference: 'Status__c' },
    { ...base, from: 'A', candidates: ['B', 'D'], reference: 'Run', line: 4, path: 'A.cls' },
    { ...base, from: 'D', candidates: ['B', 'C'], reference: 'Other' },
  ], 'A')
  expect(result.move).toEqual(['A'])
  expect(result.consumers).toEqual([])
  expect(result.blockers).toHaveLength(2)
  expect(result.blockers.join(' ')).toContain('C.cls:2')
  expect(result.blockers.join(' ')).toContain('A.cls:4')
})

it('flags dynamic and missing custom references while ignoring platform names and unrelated code', () => {
  const base = { from: 'A', kind: 'reads', line: 4, path: 'A.cls', resolution: 'unresolved' } satisfies Partial<Link>
  const result = plan([node('A'), node('B')], [
    { ...base, reference: 'Account', targetType: 'CustomObject' },
    { ...base, reference: 'Shift__c.Name', targetType: 'CustomField' },
    { ...base, reference: 'System', targetType: 'ApexClass' },
    { ...base, reference: 'MissingHelper', targetType: 'ApexClass' },
    { ...base, reference: 'Account.Amount__c', targetType: 'CustomField' },
    { ...base, kind: 'dynamic', reference: 'Database.query', resolution: 'dynamic' },
    { ...base, from: 'B', kind: 'dynamic', reference: 'Type.forName', resolution: 'dynamic' },
  ], 'A')
  expect(result.blockers).toHaveLength(3)
  expect(result.blockers.join(' ')).toContain('MissingHelper')
  expect(result.blockers.join(' ')).toContain('Account.Amount__c')
  expect(result.blockers.join(' ')).toContain('Database.query')
})

it('keeps shared and standard parent objects in place and generates an SDR-readable package.xml', async () => {
  const result = plan([
    node('account', 'CustomObject', 'Desk', 'Account'), node('flag', 'CustomField', 'Desk', 'Account.Flag__c'),
    node('shift', 'CustomObject', 'Desk', 'Shift__c'), node('free', 'CustomField', 'Desk', 'Shift__c.Free__c'),
    node('capacity', 'CustomField', 'Desk', 'Shift__c.Capacity__c'),
  ], [link('flag', 'account', 'contains'), link('free', 'shift', 'contains'), link('capacity', 'shift', 'contains')],
  'flag', 'free')
  expect(result.shared.sort()).toEqual(['account', 'shift'])
  expect(result.blockers).toEqual([])
  const dir = await mkdtemp(join(tmpdir(), 'nimba-plan-'))
  try {
    const path = join(dir, 'package.xml')
    await writeFile(path, result.manifest)
    const { ComponentSet } = await import('@salesforce/source-deploy-retrieve')
    const set = await ComponentSet.fromManifest(path)
    expect(set.size).toBe(2)
    expect(set.sourceApiVersion).toBe('63.0')
    for (const fullName of ['Account.Flag__c', 'Shift__c.Free__c']) {
      expect(set.has({ type: 'CustomField', fullName })).toBe(true)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

it('flags partial moves out of a composite XML file and escapes member names', () => {
  const result = plan([node('layout', 'Layout', 'Desk', 'Account-A & B'),
    { ...node('other'), paths: ['layout.xml'] }], [], 'layout')
  expect(result.blockers.join(' ')).toContain('layout.xml')
  expect(result.manifest).toContain('Account-A &amp; B')
  expect(() => plan([node('A')], [], 'Missing')).toThrow()
  expect(() => plan([node('A')], [link('A', 'B')], 'A')).toThrow()
})
