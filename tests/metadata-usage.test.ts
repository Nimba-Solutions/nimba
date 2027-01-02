import { expect, it } from 'vitest'
import { parse, supported } from '../src/grounding/parse.js'

it('identifies Flow launch buttons, screen components and actions without matching external URLs or arbitrary strings', () => {
  const link = '<fullName>Launch</fullName><url>/flow/Start_Shift?recordId={!Account.Id}</url>'
  const [button] = parse('objects/Account/webLinks/Launch.webLink-meta.xml', '<WebLink>' + link + '</WebLink>')
  const [, nested] = parse('objects/Account.object', '<CustomObject><webLinks>' + link + '</webLinks></CustomObject>')
  expect(nested).toEqual(button)
  expect(button?.name).toBe('Account.Launch')
  expect(button?.references).toEqual(['Account', 'Start_Shift'])
  const [external] = parse('objects/Account/webLinks/Launch.webLink-meta.xml',
    '<WebLink><url>https://example.com/flow/Wrong</url></WebLink>')
  expect(external?.references).toEqual(['Account'])
  const instance = (name: string, flow: string) => `<componentInstance><componentName>${name}</componentName>
    <componentInstanceProperties><name>flowName</name><value>${flow}</value></componentInstanceProperties></componentInstance>`
  const [page] = parse('flexipages/Home.flexipage-meta.xml', '<FlexiPage>' +
    instance('flowruntime:interview', 'Start_Shift') + instance('c:other', 'Wrong') + '</FlexiPage>')
  expect(page?.references).toContain('Start_Shift')
  expect(page?.references).not.toContain('Wrong')
  const [flow] = parse('flows/Runner.flow-meta.xml',
    '<Flow><actionCalls><actionName>Start_Shift</actionName><actionType>flow</actionType></actionCalls></Flow>')
  expect(flow?.references).toEqual(['Start_Shift'])
})

it('traces nested Lightning Flow components, distinguishing static names from bindings and comments', () => {
  const [item] = parse('lwc/screen/screen.html', `<template>
    <!-- <lightning-flow flow-api-name="Ignored"></lightning-flow> -->
    <template lwc:if={visible}>
      <lightning-flow
        flow-api-name="Start_Shift"></lightning-flow>
      <lightning-flow flow-api-name={chosen}></lightning-flow>
      <c-summary-card title="<c-ignore>"></c-summary-card>
    </template></template>`)
  expect(item?.references).toEqual(['Start_Shift', 'summaryCard'])
  expect(item?.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'calls', line: 5, reference: 'Start_Shift', targetType: 'Flow' }),
    expect.objectContaining({ kind: 'dynamic', line: 6, targetType: 'Flow' }),
  ]))
})

it('distinguishes scoped list view columns and filter operands in DX and combined objects', () => {
  const content = `<fullName>Open</fullName>
<columns>Shift__c</columns>
<filters>
  <field>Active__c</field>
  <value>Secret__c</value>
</filters>`
  const [view] = parse('objects/Team__c/listViews/Open.listView-meta.xml', '<ListView>' + content + '</ListView>')
  const [object, nested] = parse('objects/Team__c.object', '<CustomObject><listViews>' + content + '</listViews></CustomObject>')
  expect(object?.references).toEqual([])
  expect(view).toEqual(nested)
  expect(view).toMatchObject({ type: 'ListView', name: 'Team__c.Open' })
  expect(view?.evidence?.filter(item => item.targetType === 'CustomField')).toEqual([
    { kind: 'reads', role: 'column', reference: 'Team__c.Shift__c', targetType: 'CustomField', line: 2 },
    { kind: 'reads', role: 'filter', reference: 'Team__c.Active__c', targetType: 'CustomField', line: 4 },
  ])
  expect(JSON.stringify(view)).not.toContain('Secret')
})

it('tracks Visualforce controllers, extensions, component usage and field bindings without script or literal text', () => {
  const [view] = parse('pages/Roster.page', `<!-- <apex:page controller="Secret"/> -->
<apex:page standardController="Team__c"
  extensions="Roster,
              Permissions">
  <c:Header />
  <apex:outputField value="{!Team__c.Name__c}"/>
  {!IF(row.Open__c, 'Secret.Hidden__c', '')}
  <script>const x="<c:Secret/>"</script>
  {!$ObjectType.Shift__c.Fields.Start__c.Label}
</apex:page>`)
  expect(view?.references).toEqual(['Header', 'Open__c', 'Permissions', 'Roster', 'Shift__c', 'Shift__c.Start__c',
    'Team__c', 'Team__c.Name__c'])
  expect(view?.evidence).toEqual(expect.arrayContaining([
    { role: 'extension', reference: 'Permissions', kind: 'calls', targetType: 'ApexClass', line: 4 },
    { role: 'component', reference: 'Header', kind: 'ui', targetType: 'ApexComponent', line: 5 },
  ]))
  expect(parse('components/Header.component', '<apex:component controller="Banner"/>')[0]?.evidence)
    .toEqual([{ reference: 'Banner', kind: 'calls', role: 'controller', targetType: 'ApexClass', line: 1 }])
  expect(parse('pages/Roster.page-meta.xml', '<ApexPage><label>Roster</label></ApexPage>')[0]?.label).toBe('Roster')
})

it('keeps folder-qualified report IDs and normalizes custom report fields and joins', () => {
  const path = 'force-app/main/default/reports/Sales/Daily/Active.report-meta.xml'
  expect(supported(path)).toBe(true)
  const [report] = parse(path, `<Report>
    <reportType>CustomEntity$Team__c@Team__c.Owner__c</reportType>
    <columns><field>Team__c.Name__c</field></columns>
    <groupingsDown><field>Team__c$City__c</field></groupingsDown>
    <filter><criteriaItems><column>Status__c</column><value>Secret</value></criteriaItems></filter>
    <timeFrameFilter><dateColumn>Start__c</dateColumn></timeFrameFilter>
  </Report>`)
  expect(report?.name).toBe('Sales/Daily/Active')
  expect(report?.evidence?.filter(e => e.role).map(e => [e.role, e.reference, e.line])).toEqual([
    ['report-type', 'Team__c', 2], ['join', 'Team__c.Owner__c', 2], ['column', 'Team__c.Name__c', 3],
    ['grouping', 'Team__c.City__c', 4], ['filter', 'Team__c.Status__c', 5], ['filter', 'Team__c.Start__c', 6],
  ])
  const [dashboard] = parse('dashboards/Sales/Board.dashboard-meta.xml', `<Dashboard>
    <report>Sales/Daily/Active</report><reportColumn>s!Team__c.Total__c</reportColumn>
    <report>../Private</report><groupingColumn>Team__c.City__c</groupingColumn>
  </Dashboard>`)
  expect(dashboard?.references).toEqual(['Sales/Daily/Active', 'Team__c', 'Team__c.City__c', 'Team__c.Total__c'])
  expect(dashboard?.evidence).toContainEqual({ reference: report?.name, targetType: 'Report', role: 'report', kind: 'ui', line: 2 })
})

it('reads report types and table columns without inventing an object name from a child relationship', () => {
  const [item] = parse('reportTypes/TeamRoster.reportType-meta.xml', `<ReportType><baseObject>Team__c</baseObject>
    <sections><columns><table>Team__c</table><field>Start__c</field></columns>
      <columns><table>Team__c.Members__r</table><field>Joined__c</field></columns>
    </sections></ReportType>`)
  expect(item?.references).toEqual(['Joined__c', 'Team__c', 'Team__c.Start__c'])
  const [report] = parse('reports/Teams/Roster.report-meta.xml', '<Report><reportType>TeamRoster__c</reportType></Report>')
  expect(report?.references).toEqual(['TeamRoster__c'])
})

it('distinguishes quick action layout and override fields from workflow updates and template names', () => {
  const [action] = parse('quickActions/Account.NewTeam.quickAction-meta.xml', `<QuickAction>
    <targetObject>Team__c</targetObject>
    <fieldOverrides><field>Start__c</field><literalValue>Secret</literalValue></fieldOverrides>
    <quickActionLayoutItems><field>Status__c</field></quickActionLayoutItems>
  </QuickAction>`)
  expect(action?.references).toEqual(['Account', 'Team__c', 'Team__c.Start__c', 'Team__c.Status__c'])
  expect(action?.evidence?.filter(e => e.role).map(e => [e.role, e.kind])).toEqual([
    ['target', 'writes'], ['override', 'writes'], ['layout', 'ui'],
  ])
  const [rule] = parse('workflows/Account.workflow-meta.xml', `<Workflow>
    <fieldUpdates><field>Open__c</field><literalValue>Private</literalValue></fieldUpdates>
    <alerts><template>Teams/Reminder</template></alerts>
  </Workflow>`)
  expect(rule?.references).toEqual(['Account', 'Account.Open__c', 'Teams/Reminder'])
})
