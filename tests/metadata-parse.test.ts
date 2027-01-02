import { expect, it } from 'vitest'
import { parse, supported } from '../src/grounding/parse.js'

const object = 'force-app/main/default/objects/Shift__c/'
const field = object + 'fields/Open__c.field-meta.xml'
const formula = `<fullName>Open__c</fullName><label>Open &amp; available</label>
  <description>Remaining slots</description><type>Number</type>
  <formula>Slots__c - Filled__c /* Hidden__c */</formula>`

it('extracts the same typed fields from DX and Metadata API objects', () => {
  const dx = parse(field, '<CustomField>' + formula + '</CustomField>')
  expect(dx).toMatchObject([{ type: 'CustomField', name: 'Shift__c.Open__c', label: 'Open & available',
    description: 'Remaining slots', dataType: 'Number', references: ['Shift__c', 'Shift__c.Filled__c', 'Shift__c.Slots__c'] }])
  const md = parse('src/objects/Shift__c.object', `<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
    <fields>${formula}</fields><label>Shift</label></CustomObject>`)
  expect(md.slice(1)).toEqual(dx.map(item => ({ ...item, evidence: item.evidence?.map(e => ({ ...e, line: e.line + 1 })) })))
  expect(parse(object + 'Shift__c.object-meta.xml', '<CustomObject><label>Shift</label></CustomObject>')).toEqual([md[0]])
  expect(md[0]).toEqual({ name: 'Shift__c', type: 'CustomObject', label: 'Shift', references: [], evidence: [] })
})

it('tracks explicit permission grants and lookup targets without indexing arbitrary text', () => {
  const [permission] = parse('permissionsets/Coordinator.permissionset-meta.xml', `<PermissionSet>
    <label>Coordinator</label><classAccesses><apexClass>ShiftService</apexClass></classAccesses>
    <fieldPermissions><field>Shift__c.Open__c</field></fieldPermissions>
    <!-- <field>Wrong__c</field> --><description>token=private-value</description></PermissionSet>`)
  expect(permission).not.toHaveProperty('description')
  expect(permission).toMatchObject({ name: 'Coordinator', type: 'PermissionSet', label: 'Coordinator',
    references: ['ShiftService', 'Shift__c', 'Shift__c.Open__c'] })
  const [lookup] = parse(field, '<CustomField><type>Lookup</type><referenceTo>Contact</referenceTo></CustomField>')
  expect(lookup?.references).toEqual(['Contact', 'Shift__c'])
})

it('distinguishes Flow start fields from lookups, subflows and Apex actions', () => {
  const [flow] = parse('flows/Assign.flow-meta.xml', `<Flow>
    <start><object>Shift__c</object><filters><field>Open__c</field></filters></start>
    <subflows><flowName>Notify</flowName></subflows>
    <recordLookups><object>Contact</object><filters><field>Active__c</field></filters></recordLookups>
    <actionCalls><actionName>AssignHelper</actionName><actionType>apex</actionType></actionCalls>
    <assignToReference>$Record.Name</assignToReference></Flow>`)
  expect(flow).toMatchObject({ name: 'Assign', type: 'Flow',
    references: ['AssignHelper', 'Contact', 'Contact.Active__c', 'Notify', 'Shift__c', 'Shift__c.Name', 'Shift__c.Open__c'] })
})

it('recognizes Apex types and fields without treating strings or comments as code', () => {
  const [cls] = parse('classes/ShiftService.cls', `public class ShiftService {
    // Wrong.notify(); Foo__c unused;
    String token = 'secret://Hidden__c'; /* Other__c */
    Shift__c shift = new Shift__c();
    shift.Open__c = helper.Count__c;
    Notify.send([SELECT Filled__c FROM Shift__c]);
  }`)
  expect(cls).toMatchObject({ type: 'ApexClass', name: 'ShiftService' })
  expect(cls?.references).toEqual(expect.arrayContaining(['Notify', 'Shift__c', 'Shift__c.Open__c', 'Shift__c.Filled__c', 'Count__c']))
  expect(cls?.references).not.toContain('Filled__c')
  expect(JSON.stringify(cls)).not.toMatch(/Wrong|Other|Hidden|Foo|secret/)
  const [trigger] = parse('triggers/Schedule.trigger', 'trigger Schedule on Shift__c (before insert) { ShiftService.run(); }')
  expect(trigger).toMatchObject({ type: 'ApexTrigger', name: 'Schedule', references: ['ShiftService', 'Shift__c'] })
})

it('identifies LWC bundle imports, template tags and the master label by the same name', () => {
  const base = 'lwc/shiftList/shiftList.'
  const [js] = parse(base + 'js', `import find from '@salesforce/apex/ShiftService.find'
    import field from '@salesforce/schema/Shift__c.Open__c'
    // import other from 'c/other'
    import util from 'c/util'`)
  expect(js).toMatchObject({ name: 'shiftList', type: 'LightningComponentBundle',
    references: ['ShiftService', 'Shift__c', 'Shift__c.Open__c', 'util'] })
  expect(parse(base + 'html', '<template><!-- <c-wrong/> --><c-shift-row></c-shift-row></template>'))
    .toEqual([{ ...js, references: ['shiftRow'], evidence: [{ reference: 'shiftRow', kind: 'ui', line: 1, targetType: 'LightningComponentBundle' }] }])
  expect(parse(base + 'js-meta.xml', '<LightningComponentBundle><masterLabel>Shifts</masterLabel></LightningComponentBundle>'))
    .toEqual([{ ...js, references: [], evidence: [], label: 'Shifts' }])
})

it('filters out unrelated files before reading and rejects malformed supported XML without quoting it', () => {
  for (const path of ['package.xml', 'lwc/card/__tests__/card.test.js', 'classes/test.cls.bak', 'auth/token.json']) {
    expect(supported(path)).toBe(false)
    expect(parse(path, 'invalid')).toEqual([])
  }
  for (const path of [field, 'classes/Service.cls-meta.xml', 'flows/Schedule.flow', 'profiles/Admin.profile-meta.xml']) {
    expect(supported(path)).toBe(true)
    expect(() => parse(path, '<tag>private-value')).toThrow(expect.objectContaining({ code: 'METADATA_XML' }))
  }
  for (const data of ['<CustomField><label>oops</CustomField>', '<Flow/>', '<!DOCTYPE CustomField><CustomField/>']) {
    expect(() => parse(field, data)).toThrow(expect.objectContaining({ code: 'METADATA_XML' }))
  }
})
