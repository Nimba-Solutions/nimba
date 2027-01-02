import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { metadata } from '../src/grounding/catalog.js'
import { localOrg } from './server.js'

let directory: string
const field = 'billing/objects/Contract/fields/Renewal_Date__c.field-meta.xml'
const name = 'Contract.Renewal_Date__c'
const query = 'renewal date'

async function add(path: string, content: string) {
  await mkdir(join(directory, path, '..'), { recursive: true })
  await writeFile(join(directory, path), content)
}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-catalog-'))
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, directory)
  await add('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'billing', package: 'Billing' }, { path: 'sales' }] }))
  await add(field, '<CustomField><label>Renewal Date</label><type>Date</type></CustomField>')
  await add('sales/classes/Renewals.cls', 'public class Renewals { Contract item; Date nextDate = item.Renewal_Date__c; }')
  await add('sales/classes/Renewals.cls-meta.xml', '<ApexClass/>')
  await add('sales/classes/Invoice.cls', 'class Invoice { Renewals run = new Renewals(); }')
})
afterEach(() => {
  vi.unstubAllEnvs()
  return rm(directory, { recursive: true, force: true })
})

it('shows both directions across package filters and counts references beyond the examples', async () => {
  for (const id of [1, 2, 3]) await add('sales/classes/Job' + id + '.cls', 'class Job' + id + ' { Renewals run; }')
  const result = await metadata(directory, { query: 'Renewals', package: 'sales', context: true })
  const refs = result.items[0]?.references
  expect(refs?.uses.examples).toContainEqual({ name, type: 'CustomField', package: 'Billing',
    path: 'sales/classes/Renewals.cls', ambiguous: false })
  expect(refs?.usedBy.total).toBe(4)
  expect(refs?.usedBy.examples).toHaveLength(3)
  await add('sales/objects/Quote/fields/Renewal_Date__c.field-meta.xml', '<CustomField/>')
  const typed = await metadata(directory, { query: 'Renewals', context: true })
  expect(typed.items[0]?.references?.uses.examples.find(item => item.name === name)?.ambiguous).toBe(false)
  await add('sales/classes/Renewals.cls', 'class Renewals { Date nextDate = item.Renewal_Date__c; }')
  const updated = await metadata(directory, { query: 'Renewals', context: true })
  expect(updated.items[0]?.references?.uses.examples.find(item => item.name === name)?.ambiguous).toBe(true)
})

it('finds field labels, reports cross-package impact and keeps sidecars together', async () => {
  const found = await metadata(directory, { query: 'renwal date', package: 'Billing' })
  expect(found.items).toEqual([{ type: 'CustomField', name, package: 'Billing', label: 'Renewal Date', dataType: 'Date', paths: [field] }])
  const first = await metadata(directory, { name })
  expect(first.items).toHaveLength(1)
  expect(first.items[0]).toMatchObject({ name: 'Renewals', package: 'sales', via: name, ambiguous: false })
  expect(first.items[0]?.paths).toHaveLength(2)
  const all = await metadata(directory, { name, depth: 2 })
  expect(all.items[1]).toMatchObject({ name: 'Invoice', via: 'Renewals' })
  expect((await metadata(directory, { name, depth: 2, limit: 1 })).truncated).toBe(true)
})

it('refreshes edited, malformed and removed source without serving stale results', async () => {
  expect((await metadata(directory, { query })).items).toHaveLength(1)
  await add(field, '<CustomField>')
  await expect(metadata(directory, { query })).rejects.toMatchObject({ code: 'METADATA_PARSE' })
  await add(field, '<CustomField><label>Extension</label></CustomField>')
  expect((await metadata(directory, { query: 'Extension' })).items).toHaveLength(1)
  await rm(join(directory, field))
  expect((await metadata(directory, { query })).items).toEqual([])
})

it('requires a unique target and labels ambiguous references', async () => {
  await add(field.replace('billing/', 'sales/'), '<CustomField/>')
  await expect(metadata(directory, { name })).rejects.toMatchObject({ code: 'METADATA_AMBIGUOUS' })
  const hit = await metadata(directory, { name, package: 'Billing' })
  expect(hit.items[0]).toMatchObject({ name: 'Renewals', ambiguous: true })
})

it('compares visible org fields only on request and never caches them in source', async () => {
  const server = await localOrg(() => ({ name: 'Contract', fields: [
    { name: 'EndDate', label: 'End date', type: 'date' },
    { name: 'Renewal_Date__c', label: 'New date', type: 'datetime' },
  ] }))
  try {
    const request = { query: 'date', org: 'example', object: 'Contract' }
    await expect(metadata(directory, { query, org: 'example' }, server.org)).rejects.toMatchObject({ code: 'METADATA_OBJECT' })
    const result = await metadata(directory, request, server.org)
    expect(server.received).toMatchObject([{ method: 'GET', path: '/services/data/v64.0/sobjects/Contract/describe' }])
    expect(result.items.find(i => i.name === name)).toMatchObject({ dataType: 'Date', orgField: { dataType: 'datetime' } })
    expect(result.items.find(i => i.name === 'Contract.EndDate')).toMatchObject({ paths: [], orgField: { label: 'End date' } })
    expect((await metadata(directory, { query: 'EndDate' })).items).toEqual([])
  } finally { await server.close() }
})
