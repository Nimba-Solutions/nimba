import { expect, it } from 'vitest'
import { flowChecks } from '../src/grounding/flow-checks.js'

const link = (target: string, key = 'connector') => '<' + key + '><targetReference>' + target + '</targetReference></' + key + '>'
const fault = link('ReportError', 'faultConnector')

it('follows decisions and nested loops without blaming the operation after the outer loop', () => {
  const findings = flowChecks(`<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <loops><name>EachTeam</name>${link('Choose', 'nextValueConnector')}${link('SaveAll', 'noMoreValuesConnector')}</loops>
    <decisions><name>Choose</name>
      <rules>${link('Fetch')}</rules>
      ${link('EachMember', 'defaultConnector')}
    </decisions>
    <recordLookups><name>Fetch</name>${link('EachTeam')}${fault}</recordLookups>
    <loops><name>EachMember</name>${link('Create', 'nextValueConnector')}${link('Update', 'noMoreValuesConnector')}</loops>
    <recordCreates><name>Create</name>${link('EachMember')}${fault}</recordCreates>
    <recordUpdates><name>Update</name>${link('EachTeam')}${fault}</recordUpdates>
    <recordUpdates><name>SaveAll</name>${link('After')}${fault}</recordUpdates>
    <recordDeletes><name>After</name>${fault}</recordDeletes>
  </Flow>`)
  expect(findings.map(f => [f.rule, f.element, f.line, f.severity])).toEqual([
    ['soql-in-loop', 'Fetch', 7, 'error'],
    ['dml-in-loop', 'Create', 9, 'error'],
    ['dml-in-loop', 'Update', 10, 'error'],
  ])
})

it('stops when a branch joins the loop exit or cycles through an already visited element', () => {
  const results = flowChecks(`<Flow>
    <loops><name>Each</name>${link('Route', 'nextValueConnector')}${link('Batch', 'noMoreValuesConnector')}</loops>
    <decisions><name>Route</name><rules>${link('Delete')}</rules>${link('Batch', 'defaultConnector')}</decisions>
    <recordDeletes><name>Delete</name>${link('Route')}${fault}</recordDeletes>
    <recordUpdates><name>Batch</name>${fault}</recordUpdates>
  </Flow>`)
  expect(results).toMatchObject([{ rule: 'dml-in-loop', element: 'Delete' }])
})

it('limits fault findings to fallible elements with no usable fault connector', () => {
  const results = flowChecks(`<Flow>
    <actionCalls><name>Notify</name>${link('After')}</actionCalls>
    <subflows><name>Charge</name><faultConnector/></subflows>
    <recordLookups><name>Fetch</name>${fault}</recordLookups>
    <recordCreates><name>Save</name></recordCreates>
    <assignments><name>After</name></assignments>
  </Flow>`)
  expect(results.map(f => [f.rule, f.element, f.severity])).toEqual(['Notify', 'Charge', 'Save']
    .map(name => ['missing-fault-path', name, 'warning']))
})

it('locates 15 and 18 character IDs in values without leaking identifiers or matching comments and labels', () => {
  const hits = flowChecks(`<Flow>
    <label>001000000000001AAA</label>
    <constants><name>Owner</name><value><stringValue>
      005000000000001
    </stringValue></value></constants>
    <formulas><name>Pick_a00000000000001AAA</name>
      <expression>IF(TRUE, "a00000000000001AAA", "a00000000000001AAA") /* 001000000000001AAA */</expression>
    </formulas>
    <textTemplates><name>Reminder</name><text>https://example.invalid/001000000000001AAA/view</text></textTemplates>
    <constants><value><stringValue>AccountSettings</stringValue></value></constants>
    <variables><value><elementReference>Account.OwnerId</elementReference></value></variables>
  </Flow>`.replaceAll('\n', '\r\n'))
  expect(hits.map(f => [f.rule, f.element, f.line])).toEqual([
    ['hardcoded-id', 'Owner', 4], ['hardcoded-id', 'Flow', 7], ['hardcoded-id', 'Reminder', 9],
  ])
  expect(JSON.stringify(hits)).not.toMatch(/000000|example|Pick_/)
})

it('warns on explicit system access without sharing and keeps credential-like names out of findings', () => {
  expect(flowChecks('<Flow><runInMode>SystemModeWithSharing</runInMode></Flow>')).toEqual([])
  const results = flowChecks(`<Flow>
    <runInMode>SystemModeWithoutSharing</runInMode>
    <recordLookups><name>ghp_hiddenvalue</name></recordLookups>
  </Flow>`)
  expect(results).toMatchObject([
    { rule: 'system-without-sharing', element: 'Flow', line: 2 },
    { rule: 'missing-fault-path', element: 'Flow', line: 3 },
  ])
})

it('counts distinct IDs even when both values share one line in a compact formula', () => {
  const results = flowChecks('<Flow><formulas><name>Choose</name><expression>' +
    'IF({!Flag}, "001000000000001AAA", "001000000000002AAA")</expression></formulas></Flow>')
  expect(results.map(item => item.rule)).toEqual(['hardcoded-id', 'hardcoded-id'])
  expect(JSON.stringify(results)).not.toContain('001000')
})

it('distinguishes a same-record update after save from updates to related records or guarded entries', () => {
  const start = '<start><triggerType>RecordAfterSave</triggerType><recordTriggerType>CreateAndUpdate</recordTriggerType><object>Case</object></start>'
  const source = `<Flow>${start}
    <recordUpdates><name>Same</name><inputReference>$Record</inputReference>${fault}</recordUpdates>
    <recordUpdates><name>ById</name><object>Case</object><filters><field>Id</field><operator>EqualTo</operator>
      <value><elementReference>$Record.Id</elementReference></value></filters>${fault}</recordUpdates>
    <recordUpdates><name>Related</name><object>Case</object><filters><field>ParentId</field><operator>EqualTo</operator>
      <value><elementReference>$Record.Id</elementReference></value></filters>${fault}</recordUpdates>
  </Flow>`
  expect(flowChecks(source)).toMatchObject([
    { rule: 'recursive-update', element: 'Same', line: 2 },
    { rule: 'recursive-update', element: 'ById', line: 3 },
  ])
  for (const safe of [source.replace('CreateAndUpdate', 'Create'), source.replace('RecordAfterSave', 'RecordBeforeSave'),
    source.replace('</start>', '<doesRequireRecordChangedToMeetCriteria>true</doesRequireRecordChangedToMeetCriteria></start>')]) {
    expect(flowChecks(safe)).toEqual([])
  }
})

it('rejects invalid or excessive XML before returning any findings', () => {
  for (const xml of ['<Flow><bad></Flow>', '<CustomObject/>', '<!DOCTYPE Flow><Flow/>', '']) {
    expect(() => flowChecks(xml)).toThrow(expect.objectContaining({ code: 'METADATA_XML' }))
  }
  expect(() => flowChecks('<Flow>' + '<item>'.repeat(101) + '</item>'.repeat(101) + '</Flow>'))
    .toThrow(expect.objectContaining({ code: 'METADATA_SCAN_LIMIT' }))
  expect(() => flowChecks(' '.repeat(4 * 1024 * 1024 + 1))).toThrow(expect.objectContaining({ code: 'METADATA_SCAN_LIMIT' }))
})
