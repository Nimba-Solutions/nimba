import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cycles } from '../src/grounding/cycles.js'
import type { Entry } from '../src/grounding/query.js'

let directory: string
const version = '04t000000000001AAA'
const packageId = '0Ho000000000002AAA'

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'package-cycles-')) })
afterEach(() => rm(directory, { recursive: true, force: true }))

async function project(packageDirectories: { path: string; package?: string; dependencies?: object[] }[], packageAliases = {}) {
  await writeFile(join(directory, 'sfdx-project.json'), '\uFEFF' + JSON.stringify({ packageDirectories, packageAliases }))
  for (const { path } of packageDirectories) await mkdir(join(directory, path), { recursive: true })
}

function component(owner: string, name: string, ...references: string[]): Entry {
  return {
    item: { package: owner, name, type: name.includes('.') ? 'CustomField' : 'ApexClass', paths: [owner + '/classes/' + name + '.cls'] },
    evidence: references.map(reference => ({ reference, kind: 'calls', line: 1, path: owner + '/classes/' + name + '.cls' })),
  }
}

it('reports an actual closed chain through empty packages using package aliases, version aliases and IDs', async () => {
  await project([
    { path: 'c', package: 'C', dependencies: [{ package: 'B@1.2.0-1' }] },
    { path: 'a', package: 'A', dependencies: [{ package: 'legacy' }] },
    { path: 'b', package: 'B', dependencies: [{ package: 'A' }] },
    { path: 'x', dependencies: [{ packageId }, { package: 'external' }] },
  ], { 'B@1.2.0-1': version, C: packageId, legacy: packageId.slice(0, 15) })
  const result = await cycles(directory, [], 10)
  expect(result).toEqual({ truncated: false, cycles: [{
    packages: ['A', 'B', 'C'],
    edges: [
      { from: 'A', to: 'C', kind: 'declared', path: 'sfdx-project.json', reference: 'legacy' },
      { from: 'C', to: 'B', kind: 'declared', path: 'sfdx-project.json', reference: 'B@1.2.0-1' },
      { from: 'B', to: 'A', kind: 'declared', path: 'sfdx-project.json', reference: 'A' },
    ],
  }] })
})

it('resolves direct subscriber version and package IDs against local aliases only', async () => {
  await project([
    { path: 'one', dependencies: [{ subscriberPackageVersionId: version.slice(0, 15) }] },
    { path: 'two', dependencies: [{ packageId, versionNumber: '1.2.3.LATEST' }] },
  ], { 'two@1.0.0-2': version, one: packageId })
  expect((await cycles(directory, [], 10)).cycles[0]?.packages).toEqual(['one', 'two'])
  await project([
    { path: 'one', dependencies: [{ subscriberPackageVersionId: version }] },
    { path: 'two', dependencies: [{ package: 'one' }] },
  ])
  expect((await cycles(directory, [], 10)).cycles).toEqual([])
})

it('prefers declarations and identifies the exact source path for an inferred return edge', async () => {
  await project([{ path: 'core', dependencies: [{ package: 'ui' }] }, { path: 'ui' }])
  const view = component('ui', 'Widget', 'thing')
  view.item.paths = ['ui/lwc/widget/widget.html', 'ui/lwc/widget/widget.js']
  view.evidence[0]!.path = 'ui/lwc/widget/widget.js'
  const result = await cycles(directory, [view, component('core', 'Thing', 'Widget')], 10)
  expect(result.cycles[0]?.edges).toEqual([
    { from: 'core', to: 'ui', kind: 'declared', path: 'sfdx-project.json', reference: 'ui' },
    { from: 'ui', to: 'core', kind: 'inferred', path: 'ui/lwc/widget/widget.js', reference: 'thing' },
  ])
})

it('excludes same-package references and ambiguous short field names', async () => {
  await project([{ path: 'billing' }, { path: 'support' }])
  const items = [
    component('billing', 'Invoice', 'Amount__c', 'InvoiceLine'),
    component('billing', 'InvoiceLine', 'Invoice'),
    component('support', 'Account.Amount__c', 'Invoice'),
    component('support', 'Contract.Amount__c'),
  ]
  expect((await cycles(directory, items, 10)).cycles).toEqual([])
  items[0]!.evidence.push({ reference: 'Account.Amount__c', kind: 'reads', line: 2, path: items[0]!.item.paths[0]! })
  expect((await cycles(directory, items, 10)).cycles[0]?.packages).toEqual(['billing', 'support'])
})

it('reports separate components deterministically, including explicit self-dependencies, with a result limit', async () => {
  await project([
    { path: 'z', dependencies: [{ package: 'w' }] }, { path: 'w', dependencies: [{ package: 'z' }] },
    { path: 'b', dependencies: [{ package: 'a' }] }, { path: 'a', dependencies: [{ package: 'a' }] },
  ])
  const result = await cycles(directory, [], 1)
  expect(result).toMatchObject({ truncated: true, cycles: [{ packages: ['a'], edges: [{ from: 'a', to: 'a' }] }] })
})

it('uses one real path even when no single cycle can visit all members exactly once', async () => {
  await project([
    { path: 'a', dependencies: [{ package: 'b' }, { package: 'c' }] },
    { path: 'b', dependencies: [{ package: 'a' }] },
    { path: 'c', dependencies: [{ package: 'a' }] },
  ])
  const result = await cycles(directory, [], 10)
  expect(result.cycles).toMatchObject([{ packages: ['a', 'b', 'c'], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }])
})

it('rejects conflicting package names, invalid declarations and linked project files without leaking contents', async () => {
  await project([{ path: 'first', package: 'Same' }, { path: 'second', package: 'Same' }])
  await expect(cycles(directory, [], 10)).rejects.toMatchObject({ code: 'METADATA_DEPENDENCIES' })
  await project([{ path: 'first', dependencies: [{ private: 'private-data' }] }])
  await expect(cycles(directory, [], 10)).rejects.toMatchObject({ code: 'METADATA_DEPENDENCIES' })
  await project([{ path: 'first' }])
  await link(join(directory, 'sfdx-project.json'), join(directory, 'linked'))
  await expect(cycles(directory, [], 10)).rejects.toMatchObject({ code: 'METADATA_DEPENDENCIES' })
})

it('honors cancellation before opening the project', async () => {
  await expect(cycles(directory, [], 10, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
})
