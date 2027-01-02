import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import { metadata } from '../src/grounding/catalog.js'
import { withPolicy } from '../src/policy.js'

const packages = [
  {
    name: 'Billing', object: 'Subscription__c', label: 'Subscription',
    fields: [
      ['Expiry__c', 'Expiration Date', 'Date the agreement ends', 'Date'],
      ['Start__c', 'Start Date', 'First day of paid service', 'Date'],
      ['Fee__c', 'Fee', 'Monthly subscription price', 'Currency'],
      ['Reference__c', 'Reference', 'Invoice number used for reconciliation', 'Text'],
      ['Status__c', 'Status', 'Current payment state', 'Text'],
    ],
  },
  {
    name: 'Events', object: 'Booking__c', label: 'Conference Registration',
    fields: [
      ['Start__c', 'Start Date', 'First day of the conference', 'Date'],
      ['Fee__c', 'Fee', 'Ticket price per attendee', 'Currency'],
      ['Status__c', 'Status', 'Registration confirmation state', 'Text'],
      ['Reference__c', 'Reference', 'Admission ticket number', 'Text'],
      ['Capacity__c', 'Capacity', 'Maximum number of guests allowed in the room', 'Number'],
    ],
  },
  {
    name: 'Fulfillment', object: 'Shipment__c', label: 'Shipment',
    fields: [
      ['Status__c', 'Status', 'Delivery progress', 'Text'],
      ['Reference__c', 'Reference', 'Carrier tracking number', 'Text'],
      ['Fee__c', 'Fee', 'Postage cost for the parcel', 'Currency'],
      ['Arrival__c', 'Expected Arrival', 'Estimated delivery date', 'Date'],
      ['Weight__c', 'Weight', 'Mass of the parcel in kilograms', 'Number'],
    ],
  },
] as const

async function fixture(root: string) {
  const packageDirectories = packages.map(({ name }) => ({ path: name.toLowerCase(), package: name }))
  await writeFile(join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories }))
  for (const { name, object, label, fields } of packages) {
    const dir = join(root, name.toLowerCase(), 'objects', object)
    await mkdir(join(dir, 'fields'), { recursive: true })
    await writeFile(join(dir, object + '.object-meta.xml'), '<CustomObject><label>' + label + '</label></CustomObject>')
    for (const [id, title, help, type] of fields) {
      await writeFile(join(dir, 'fields', id + '.field-meta.xml'),
        `<CustomField><fullName>${id}</fullName><label>${title}</label><inlineHelpText>${help}</inlineHelpText><type>${type}</type></CustomField>`)
    }
  }
}

const cases = [
  ['identifier', 'Subscription__c.Fee__c', 'Subscription__c.Fee__c'],
  ['identifier', 'Booking__c.Start__c', 'Booking__c.Start__c'],
  ['identifier', 'Shipment__c.Reference__c', 'Shipment__c.Reference__c'],
  ['package', 'Events fee', 'Booking__c.Fee__c'],
  ['package', 'Billing status', 'Subscription__c.Status__c'],
  ['package', 'Fulfillment fee', 'Shipment__c.Fee__c'],
  ['object', 'Conference registration status', 'Booking__c.Status__c'],
  ['object', 'Subscription start date', 'Subscription__c.Start__c'],
  ['help', 'ticket price per attendee', 'Booking__c.Fee__c'],
  ['help', 'carrier tracking number', 'Shipment__c.Reference__c'],
  ['help', 'invoice number used for reconciliation', 'Subscription__c.Reference__c'],
  ['intent', 'When does the agreement expire?', 'Subscription__c.Expiry__c'],
  ['intent', 'How many people can fit in the venue?', 'Booking__c.Capacity__c'],
  ['intent', 'How heavy is the package?', 'Shipment__c.Weight__c'],
  ['intent', 'When will my order arrive?', 'Shipment__c.Arrival__c'],
] as const

export function metrics(ranks: number[]) {
  const count = ranks.length
  const hit = (k: number) => ranks.filter(rank => rank > 0 && rank <= k).length / count
  const mrr10 = ranks.reduce((sum, rank) => sum + (rank > 0 && rank <= 10 ? 1 / rank : 0), 0) / count
  return { count, top1: hit(1), top3: hit(3), mrr10 }
}

export async function benchmark(policyRoot: string, model: string) {
  const root = await mkdtemp(join(tmpdir(), 'nimba-rank-'))
  const results = []
  try {
    await fixture(root)
    for (const [group, query, expected] of cases) {
      const result = await withPolicy(policyRoot, () => metadata(root, { query, type: 'CustomField', semantic: true, limit: 10 }))
      const rank = result.items.findIndex(item => item.name === expected) + 1
      results.push({ group, query, expected, rank, first: result.items[0]?.name })
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
  const report = metrics(results.map(r => r.rank))
  const misses = results.filter(r => r.rank !== 1)
  console.log(JSON.stringify({ model, ...report, misses }, null, 2))
  expect(misses.filter(r => r.group === 'identifier')).toEqual([])
  expect(report.top1).toBeGreaterThanOrEqual(0.8)
  expect(report.top3).toBeGreaterThanOrEqual(0.93)
  expect(report.mrr10).toBeGreaterThanOrEqual(0.85)
  return report
}
