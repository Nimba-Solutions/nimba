import { afterEach, expect, it } from 'vitest'
import { orgDependencies } from '../src/grounding/org-dependencies.js'
import type { Vertex } from '../src/grounding/report.js'
import { localOrg, records } from './server.js'

const seed: Vertex = { id: 's', name: 'Schedule', type: 'ApexClass', package: 'Desk', paths: ['Schedule.cls'] }
const apex = { Id: '01p000000000001AAA', Name: seed.name, NamespacePrefix: null }
const field = { Id: '00N000000000002AAA', DeveloperName: 'Free', NamespacePrefix: null,
  EntityDefinition: { QualifiedApiName: 'Shift__c' } }
const pair = {
  MetadataComponentId: apex.Id, MetadataComponentType: 'ApexClass', MetadataComponentName: apex.Name,
  MetadataComponentNamespace: null, RefMetadataComponentId: field.Id, RefMetadataComponentType: 'CustomField',
  RefMetadataComponentName: field.DeveloperName, RefMetadataComponentNamespace: null,
}
const incoming = {
  MetadataComponentId: '01p000000000003AAA', MetadataComponentType: 'ApexClass', MetadataComponentName: 'Caller',
  MetadataComponentNamespace: 'billing', RefMetadataComponentId: apex.Id, RefMetadataComponentType: 'ApexClass',
  RefMetadataComponentName: apex.Name, RefMetadataComponentNamespace: null,
}
const close: Array<() => Promise<unknown>> = []
async function local(...args: Parameters<typeof localOrg>) {
  const server = await localOrg(...args)
  close.push(server.close)
  return server
}
afterEach(async () => { await Promise.all(close.splice(0).map(stop => stop())) })

it('checks both directions by ID, qualifies neighboring fields and preserves external namespaces', async () => {
  const reads: boolean[] = []
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (soql?.includes('FROM CustomField')) return records(field)
    return soql?.includes('WHERE RefMetadataComponentId') ? records(incoming) : records(pair)
  }, { guards: [{ name: 'audit', async before(request) { reads.push(!request.writes) } }] })
  const evidence = await orgDependencies(org, [seed], 'both')
  expect(evidence.checked).toEqual(['s'])
  const subject = { name: 'Schedule', type: 'ApexClass' }
  expect(evidence.references).toEqual([
    { from: subject, to: { name: 'Shift__c.Free__c', type: 'CustomField' } },
    { from: { name: 'Caller', type: 'ApexClass', namespace: 'billing' }, to: subject },
  ])
  expect(JSON.stringify(evidence)).not.toContain(apex.Id)
  expect(evidence.warnings.join(' ')).toMatch(/reports/)
  expect(reads).toEqual([true, true, true, true])
  expect(received.every(({ method, path }) => method === 'GET' && path === '/services/data/v64.0/tooling/query')).toBe(true)
  expect(received.map(row => row.soql)).toEqual([
    expect.stringContaining("WHERE Name = 'Schedule' AND NamespacePrefix = null LIMIT 2"),
    expect.stringMatching(/WHERE MetadataComponentId = '01p000000000001AAA'$/),
    expect.stringMatching(/WHERE RefMetadataComponentId = '01p000000000001AAA'$/),
    expect.stringContaining("WHERE Id IN ('00N000000000002AAA')"),
  ])
})

it('scopes custom fields by object and namespace, deduplicating pairs checked from both endpoints', async () => {
  const namespaced = { ...field, NamespacePrefix: 'addon', EntityDefinition: { QualifiedApiName: 'desk__Shift__c' } }
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records({ ...apex, NamespacePrefix: 'desk' })
    if (soql?.includes('FROM CustomField')) return records(namespaced)
    if (soql?.includes("WHERE MetadataComponentId = '" + apex.Id) || soql?.includes("WHERE RefMetadataComponentId = '" + field.Id)) {
      return records({ ...pair, MetadataComponentNamespace: 'desk', RefMetadataComponentNamespace: 'addon' })
    }
    return records()
  }, { namespace: 'desk' })
  const other = { ...seed, id: 'field', name: 'Shift__c.addon__Free__c', type: 'CustomField' }
  const result = await orgDependencies(org, [seed, other], 'both')
  expect(result.checked).toEqual(['s', 'field'])
  expect(result.references).toEqual([{
    from: { name: 'Schedule', type: 'ApexClass', namespace: 'desk' },
    to: { name: other.name, type: 'CustomField', namespace: 'addon' },
  }])
  expect(received[0]?.soql).toContain("NamespacePrefix = 'desk'")
  expect(received.find(r => r.soql?.includes('FROM CustomField'))?.soql)
    .toContain("DeveloperName = 'Free' AND NamespacePrefix = 'addon' AND EntityDefinition.QualifiedApiName = 'desk__Shift__c'")
})

const definition = { DeveloperName: 'Shift_Flow', NamespacePrefix: null,
  ActiveVersionId: '301000000000001AAA', LatestVersionId: '301000000000002AAA' }

it.each([true, false])('queries the active Flow version when available and otherwise the latest (active %s)', async active => {
  const { org, received } = await local(({ soql }) => soql?.includes('FROM FlowDefinition')
    ? records({ ...definition, ActiveVersionId: active ? definition.ActiveVersionId : null }) : records())
  const report = await orgDependencies(org, [{ ...seed, type: 'Flow', name: definition.DeveloperName }], 'uses')
  expect(report.checked).toEqual(['s'])
  expect(received[1]?.soql).toContain(active ? definition.ActiveVersionId : definition.LatestVersionId)
  expect(report.warnings.join(' ')).toContain(active ? 'the active version' : 'no active version')
})

it('distinguishes inactive Flow callers from active callers even when their display labels agree', async () => {
  const ids = [definition.ActiveVersionId, definition.LatestVersionId]
  const { org } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (soql?.includes('FROM Flow WHERE')) return records(...ids.map((Id, i) => ({ Id, Definition: definition, VersionNumber: i + 1 })))
    return records(...ids.map(MetadataComponentId => ({ ...incoming, MetadataComponentId, MetadataComponentType: 'Flow',
      MetadataComponentName: 'Display label', MetadataComponentNamespace: null })))
  })
  const report = await orgDependencies(org, [seed], 'used-by')
  expect(report.references.map(item => item.from)).toEqual([
    { name: 'Shift_Flow', type: 'Flow', active: true, version: 1 },
    { name: 'Shift_Flow', type: 'Flow', active: false, version: 2 },
  ])
})

it('never scans by untrusted names or falls back to another namespace', async () => {
  const { org, received } = await local(() => records({ ...apex, NamespacePrefix: 'managed' }))
  const result = await orgDependencies(org, [seed, { ...seed, type: 'Report' }, { ...seed, name: "X' OR Name != 'A" }], 'both')
  expect(result.checked).toEqual([])
  expect(result.warnings).toHaveLength(4)
  expect(received).toHaveLength(1)
  await expect(orgDependencies(org, Array(11).fill(seed), 'both')).rejects.toMatchObject({ code: 'METADATA_ORG_SELECTION' })
  expect(received).toHaveLength(1)
})

it('does not follow dependency cursors, accept a capped response or ignore missing rows', async () => {
  const replies = [
    { ...records(pair), done: false, nextRecordsUrl: '/services/data/v64.0/tooling/query/more' },
    { ...records(pair), nextRecordsUrl: 'https://invalid.example/' },
    { ...records(pair), totalSize: 2 }, records(...Array(2000).fill(pair)),
  ]
  const { org, received } = await local(({ soql }) => soql?.includes('FROM ApexClass') ? records(apex) : replies.shift())
  for (let i = 0; i < 4; i++) {
    await expect(orgDependencies(org, [seed], 'uses')).rejects.toMatchObject({ code: 'METADATA_ORG_LIMIT' })
  }
  expect(received).toHaveLength(8)
})

it('refuses unrelated references, mismatched namespaces and incomplete identities', async () => {
  const replies = [{ ...incoming, RefMetadataComponentId: field.Id },
    { ...incoming, RefMetadataComponentNamespace: 'different' }, { ...incoming, MetadataComponentName: null }]
  const { org, received } = await local(({ soql }) => soql?.includes('FROM ApexClass') ? records(apex) : records(replies.shift()!))
  for (let i = 0; i < 3; i++) {
    await expect(orgDependencies(org, [seed], 'used-by')).rejects.toMatchObject({ code: 'METADATA_ORG_REFERENCE' })
  }
  expect(received).toHaveLength(6)
})

it('honors request guards and cancellation before issuing another query', async () => {
  const guard = await local(() => records(), { guards: [{ name: 'deny', async before() { throw new Error('denied') } }] })
  await expect(orgDependencies(guard.org, [seed], 'both')).rejects.toThrow(/denied/)
  expect(guard.received).toEqual([])
  const controller = new AbortController()
  const { org, received } = await local(() => {
    controller.abort()
    return records(apex)
  })
  await expect(orgDependencies(org, [seed], 'both', controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(received).toHaveLength(1)
})
