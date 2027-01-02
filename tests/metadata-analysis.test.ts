import { expect, it } from 'vitest'
import { hotspots, impactedTests } from '../src/grounding/analysis.js'
import { parse } from '../src/grounding/parse.js'
import type { Entry } from '../src/grounding/query.js'

function source(name: string, code: string): Entry {
  const path = code.startsWith('trigger ') ? 'triggers/' + name + '.trigger' : 'classes/' + name + '.cls'
  const component = parse(path, code)[0]!
  return {
    item: { name, type: component.type, paths: [path], package: 'Desk' },
    evidence: component.evidence!.map(e => ({ ...e, path })),
    testClass: component.testClass,
  }
}

const handler = source('ShiftHandler', 'class ShiftHandler { static void run() {} }')
const trigger = source('OnShift', 'trigger OnShift on Shift__c (after insert) { ShiftHandler.run(); }')
const factory = source('Factory', '@IsTest class Factory { static void seed() {\ninsert new Shift__c(); } }')
const test = source('ShiftTest', '@isTest class ShiftTest { @IsTest(SeeAllData=false) static void verify() { Factory.seed(); } }')
const direct = source('Legacy', 'class Legacy { static testMethod void check() { ShiftHandler.run(); } }')

it('explains an indirect test through a helper and trigger without selecting the helper', () => {
  const entries = [handler, trigger, factory, test, direct]
  const result = impactedTests(entries, { tests: ['ShiftHandler'] })
  expect(result.total).toBe(2)
  expect(result.items).toMatchObject([
    { name: 'Legacy', possible: false, chain: [{ from: 'Legacy', to: 'ShiftHandler', line: 1 }] },
    { name: 'ShiftTest', possible: true, chain: [
      { from: 'ShiftTest', to: 'Factory', possible: false },
      { from: 'Factory', to: 'OnShift', possible: true, kind: 'trigger', operation: 'insert',
        object: 'Shift__c', line: 2, path: 'classes/Factory.cls' },
      { from: 'OnShift', to: 'ShiftHandler', possible: false },
    ] },
  ])
  expect(impactedTests(entries, { tests: ['ShiftHandler'], depth: 2 }).total).toBe(1)
  expect(impactedTests(entries, { tests: ['ShiftHandler'], limit: 1 })).toMatchObject({ total: 2, truncated: true })
  expect(impactedTests([handler, { ...trigger, inactive: true }, factory, test], { tests: ['ShiftHandler'] }).items).toEqual([])
})

it('selects a changed test once, prefers the nearest target, and ignores test-like comments and literals', () => {
  const fake = source('PretendTest', `class PretendTest {
    // @isTest static void verify() {}
    String value = 'static testMethod void verify() {}';
    void main() { ShiftHandler.run(); }
  }`)
  const result = impactedTests([handler, fake, trigger, factory, test, direct], {
    tests: ['ShiftHandler', 'Factory', 'legacy', 'Legacy'],
  })
  expect(result.targets).toHaveLength(3)
  expect(result.items).toMatchObject([
    { name: 'Legacy', possible: false, chain: [] },
    { name: 'ShiftTest', possible: false, chain: [{ to: 'Factory' }] },
  ])
  expect(() => impactedTests([handler], { tests: ['Missing'] })).toThrow(/full name/)
})

it('counts only links that require a possible step as possible', () => {
  const entries = [handler, trigger, factory, test, direct]
  const result = hotspots(entries, { hotspots: true })
  expect(result.items.find(item => item.name === 'OnShift')).toMatchObject({
    incoming: 1, outgoing: 1, dependencies: 1, dependents: 2, possibleDependents: 2, possibleDependencies: 0, score: 2,
  })
  expect(result.items.find(item => item.name === 'ShiftHandler')).toMatchObject({
    incoming: 2, dependents: 4, possibleDependents: 2,
  })
  expect(hotspots(entries, { hotspots: true, type: 'ApexTrigger', depth: 1 })).toMatchObject({
    total: 1, items: [{ dependents: 1, dependencies: 1, score: 1 }],
  })
})

function linked(name: string, ...targets: string[]): Entry {
  return {
    item: { name, type: 'ApexClass', paths: [name + '.cls'] },
    evidence: targets.map(reference => ({ reference, kind: 'calls', path: name + '.cls', line: 1 })),
  }
}

it('counts unique callers and targets through cycles and diamonds, excluding self references', () => {
  const entries = [linked('A', 'B', 'C', 'B'), linked('B', 'C'), linked('C', 'B', 'D'), linked('D', 'D'), linked('E')]
  const result = hotspots(entries, { hotspots: true, limit: 2 })
  expect(result).toMatchObject({
    total: 4, truncated: true, items: [
      { name: 'B', incoming: 2, outgoing: 1, dependents: 2, dependencies: 2, score: 4 },
      { name: 'C', incoming: 2, outgoing: 2, dependents: 2, dependencies: 2, score: 4 },
    ],
  })
  expect(hotspots(entries, { hotspots: true, limit: 2, depth: 20 })).toEqual(result)
})

it('prefers a longer resolved route to an ambiguous shortcut', () => {
  const other = linked('Target')
  other.item.package = 'Other'
  const changed = linked('Target')
  changed.item.package = 'Desk'
  other.item.type = 'Flow'
  const intermediate = linked('Via', 'Target')
  intermediate.evidence[0]!.targetType = 'ApexClass'
  const entries = [changed, other, intermediate, { ...linked('Check', 'Target', 'Via'), testClass: true }]
  const request = { tests: ['Target'], package: 'Desk' }
  expect(impactedTests(entries, request).items).toMatchObject([{ possible: false, chain: [{ to: 'Via' }, { to: 'Target' }] }])
  expect(impactedTests(entries, { ...request, depth: 1 }).items).toMatchObject([{ possible: true }])
  expect(hotspots(entries, { hotspots: true, package: 'Desk' }).items).toMatchObject([{ dependents: 2, possibleDependents: 0 }])
})
