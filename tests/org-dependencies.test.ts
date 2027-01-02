import { afterEach, expect, it } from 'vitest'
import { bulkDependencies } from '../src/grounding/org-bulk.js'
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
const header = 'RefMetadataComponentId,RefMetadataComponentType,RefMetadataComponentName,RefMetadataComponentNamespace,'
  + 'MetadataComponentId,MetadataComponentType,MetadataComponentName,MetadataComponentNamespace'
const report = apex.Id + ',ApexClass,Schedule,,00O000000000003AAA,Report,"Volunteers, ""Open""",'

it.each(['', '\uFEFF'])('accepts a reordered Bulk API header and quoted report names with optional BOM %j', async bom => {
  const csv = bom + [header, report, report, report.replace('Schedule,,', 'Schedule,billing,')].join('\r\n') + '\r\n'
  const result = await bulkDependencies(csv, [seed], 'used-by')
  expect(result.checked).toEqual(['s'])
  expect(result.references).toEqual([{
    from: { type: 'Report', name: 'Volunteers, "Open"' }, to: { type: 'ApexClass', name: 'Schedule' },
  }])
  expect(JSON.stringify(result)).not.toContain(apex.Id)
  expect(result.warnings.join(' ')).toMatch(/completeness.*report folders/)
  expect((await bulkDependencies(csv, [seed], 'uses')).checked).toEqual([])
})

it('does not infer a field owner or a report folder from an unqualified export name', async () => {
  const csv = header + '\n' + report.replace('ApexClass,Schedule', 'CustomField,Free')
  const result = await bulkDependencies(csv, [
    { ...seed, name: 'Shift__c.Free__c', type: 'CustomField' },
    { ...seed, id: 'report', type: 'Report', name: 'Desk/Volunteers, "Open"' },
  ], 'both')
  expect(result.references).toEqual([])
  expect(result.checked).toEqual([])
})

it('rejects conflicting Salesforce identities even when the API names agree', async () => {
  const csv = [header, report, report.replace(apex.Id, incoming.MetadataComponentId)].join('\n')
  await expect(bulkDependencies(csv, [seed], 'both')).rejects.toMatchObject({ code: 'METADATA_BULK_AMBIGUOUS' })
})

it('blocks invalid or sensitive CSV without disclosing cells in errors', async () => {
  for (const csv of ['', header.replace('RefMetadataComponentId', 'MetadataComponentId'), header + '\n' + report + ',"',
    header + '\n' + report.replace('Volunteers', 'ghp_sensitive'), header + '\n' + report.slice(0, -1),
    header + '\n' + report.replace('Volunteers', 'admin@example.com')]) {
    const failure = bulkDependencies(csv, [seed], 'both')
    await expect(failure).rejects.toMatchObject({ code: 'METADATA_BULK_CSV' })
    await expect(failure).rejects.not.toThrow(/Volunteers|ghp_sensitive|example.com|Schedule/)
  }
})

it('rejects oversized or cancelled reads without returning partial export matches', async () => {
  const csv = header + '\n' + (report + '\n').repeat(5001)
  await expect(bulkDependencies(csv, [seed], 'both')).rejects.toMatchObject({ code: 'METADATA_BULK_LIMIT' })
  const controller = new AbortController()
  const pending = bulkDependencies(csv, [seed], 'both', controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
})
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

it('rejects dependency cursors, unsplittable capped responses and missing rows', async () => {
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

function callers(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...incoming, MetadataComponentId: '01p' + String(i + 3).padStart(12, '0') + 'AAA', MetadataComponentName: 'Caller' + i,
  }))
}

it('includes types unseen at the cap and never filters on StandardEntity', async () => {
  const selected = callers(1500).map(row => ({
    ...pair, RefMetadataComponentId: row.MetadataComponentId, RefMetadataComponentName: row.MetadataComponentName,
    RefMetadataComponentType: 'ApexClass',
  }))
  const standard = selected.slice(0, 500).map((row, i) => ({
    ...row, RefMetadataComponentId: 'Object' + i, RefMetadataComponentType: 'StandardEntity', RefMetadataComponentName: 'Object' + i,
  }))
  const extra = { ...selected[0]!, RefMetadataComponentId: '01q000000000001AAA', RefMetadataComponentType: 'ApexTrigger' }
  const reads: boolean[] = []
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (soql?.includes("RefMetadataComponentType = 'ApexClass'")) return records(...selected)
    if (soql?.includes("RefMetadataComponentType != 'ApexClass'")) return records(...standard, extra)
    return records(...selected, ...standard)
  }, { guards: [{ name: 'audit', async before(request) { reads.push(!request.writes) } }] })
  const result = await orgDependencies(org, [seed], 'uses')
  expect(result.references).toHaveLength(2001)
  expect(result.references.at(-1)?.to.type).toBe('ApexTrigger')
  expect(result.warnings.join(' ')).toContain('2 additional Tooling API queries')
  expect(reads).toEqual([true, true, true, true])
  for (const { soql } of received.slice(1)) {
    expect(soql).toContain("WHERE MetadataComponentId = '" + apex.Id + "'")
    expect(soql).not.toMatch(/StandardEntity|\b(?:LIKE|IN|OFFSET|LIMIT)\b/)
  }
})

it('partitions callers by namespace, preserving local callers with no namespace', async () => {
  const rows = callers(2100).map((row, i) => ({ ...row, MetadataComponentNamespace: i < 850 ? 'billing' : null }))
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (soql?.includes('MetadataComponentType !=')) return records()
    if (soql?.includes("MetadataComponentNamespace = 'billing'")) return records(...rows.slice(0, 850))
    if (soql?.includes("MetadataComponentNamespace != 'billing'")) return records(...rows.slice(850))
    return records(...rows.slice(0, 2000))
  })
  const result = await orgDependencies(org, [seed], 'used-by')
  expect(result.references).toHaveLength(2100)
  expect(result.references.filter(row => row.from.namespace)).toHaveLength(850)
  expect(received.find(req => req.soql?.includes('Namespace != '))?.soql).toContain('MetadataComponentNamespace = null OR')
  expect(received.slice(1).every(req => req.soql?.includes("WHERE RefMetadataComponentId = '" + apex.Id + "'"))).toBe(true)
})

it.each([2050, 2400])('checks complementary ID queries and fails on a residual cap with %s callers', async count => {
  const rows = callers(count)
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (soql?.includes('MetadataComponentType !=') || soql?.includes('MetadataComponentNamespace !=')) return records()
    const excluded = soql?.includes('MetadataComponentId != ')
    const ids = new Set([...(soql ?? '').matchAll(/\bMetadataComponentId (?:=|!=) '(\w+)'/g)].map(match => match[1]))
    const matches = ids.size ? rows.filter(row => ids.has(row.MetadataComponentId) !== excluded) : rows
    return records(...matches.slice(0, 2000))
  })
  const result = orgDependencies(org, [seed], 'used-by')
  if (count === 2050) expect((await result).references).toHaveLength(count)
  else await expect(result).rejects.toMatchObject({ code: 'METADATA_ORG_LIMIT' })
  expect(received.length).toBeLessThan(10)
  expect(received.every(req => encodeURIComponent(req.soql!).length <= 7500)).toBe(true)
})

it.each(['omitted', 'misplaced', 'cancelled'])('rejects %s split results', async reason => {
  const controller = new AbortController()
  const rows = callers(2000)
  const { org, received } = await local(({ soql }) => {
    if (soql?.includes('FROM ApexClass')) return records(apex)
    if (!soql?.includes(' AND ')) return records(...rows)
    if (reason === 'cancelled') controller.abort()
    if (soql.includes('MetadataComponentType !=')) return records()
    return reason === 'misplaced' ? records({ ...incoming, MetadataComponentType: 'ApexTrigger' }) : records(...rows.slice(1))
  })
  await expect(orgDependencies(org, [seed], 'used-by', controller.signal))
    .rejects.toMatchObject({ code: reason === 'cancelled' ? 'CANCELLED' : 'METADATA_ORG_REFERENCE' })
  expect(received.length).toBeLessThanOrEqual(4)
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
