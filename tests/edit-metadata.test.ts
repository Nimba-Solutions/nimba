import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { z } from 'zod'
import { readXml, writeManifest, writeXml, type XmlNode } from '../src/metadata/xml.js'
import { AddIPRanges, AddPermissionSetPermissions, ProfileGrantAllAccess } from '../src/tasks/edit-access.js'
import { SetDuplicateRuleStatus } from '../src/tasks/edit-duplicate-rules.js'
import { UpdateMetadataFirstChildText } from '../src/tasks/edit-first-child-text.js'
import { AddFieldsToPageLayout, AddRecordPlatformActionListItem, AddRelatedLists } from '../src/tasks/edit-layouts.js'
import type { EditMetadata } from '../src/tasks/edit-metadata.js'
import { AddFieldsToFieldSet, SetFieldHelpText, SetObjectSettings } from '../src/tasks/edit-objects.js'
import { AddPicklistEntries, AddValueSetEntries } from '../src/tasks/edit-picklists.js'
import { metadataOrg } from './metadata.js'
import { deployedFiles, isDeploy } from './soap.js'

/** Runs only a task's change to the XML, which needs no org. */
function edit<Edit>(Task: new (context: never, options: never) => EditMetadata<Edit>, name: string, body: string, options: object): string {
  const task = new Task({ projectDir: '.' } as never, options as never) as unknown as
    { type: string; schema: z.ZodType<Edit>; change(node: XmlNode, name: string, edit: Edit): void }
  const node = readXml(`<${task.type}>${body}</${task.type}>`, task.type)
  task.change(node, name, task.schema.parse(options))
  return writeXml(task.type, node).replace(/>\s+</g, '><')
}

it('adds a standard value once, and names what a value lacks', () => {
  const existing = '<standardValue><fullName>A &amp; B</fullName><default>true</default><label>Old</label></standardValue>'
  const entries = [{ fullName: 'A & B', label: 'New' }, { fullName: 'C', label: 'C', closed: true }]
  expect(edit(AddValueSetEntries, 'CaseStatus', existing, { api_names: 'CaseStatus', entries: [{ ...entries[0], closed: false }, entries[1]] })).toContain(
    `${existing}<standardValue><fullName>C</fullName><default>false</default><label>C</label><closed>true</closed></standardValue></StandardValueSet>`)
  expect(() => edit(AddValueSetEntries, 'CaseStatus', existing, { api_names: 'CaseStatus', entries })).toThrow('A value for CaseStatus needs closed.')
})

it('adds a picklist value in place, for the record types that offer it, and moves the default', () => {
  const xml = edit(AddPicklistEntries, 'A__c',
    '<fields><fullName>P__c</fullName><valueSet><valueSetDefinition><value><fullName>One</fullName><default>true</default></value></valueSetDefinition></valueSet></fields>'
    + '<recordTypes><fullName>R</fullName><picklistValues><picklist>P__c</picklist><values><fullName>A%2FB</fullName><default>false</default></values></picklistValues></recordTypes>'
    + '<recordTypes><fullName>Other</fullName></recordTypes>',
    { picklists: 'A__c.P__c', record_types: 'R', entries: [{ fullName: 'A/B', default: true, add_before: 'One' }] })
  expect(xml).toContain('<value><fullName>A/B</fullName><default>true</default><label>A/B</label></value><value><fullName>One</fullName><default>false</default></value>')
  expect(xml).toContain('<values><fullName>A%2FB</fullName><default>true</default></values></picklistValues>')
  expect(xml).toContain('<recordTypes><fullName>Other</fullName></recordTypes>')
})

it('updates a permission that exists and adds one that does not', () => {
  const xml = edit(AddPermissionSetPermissions, 'S', '<fieldPermissions><editable>false</editable><field>A.B</field><readable>false</readable></fieldPermissions>',
    { api_names: 'S', field_permissions: [{ field: 'A.B' }, { field: 'A.C', editable: false }] })
  expect(xml).toContain('<fieldPermissions><editable>true</editable><field>A.B</field><readable>true</readable></fieldPermissions>'
    + '<fieldPermissions><field>A.C</field><editable>false</editable><readable>true</readable></fieldPermissions>')
})

it('turns a duplicate rule off, and keeps the rest of it', () => {
  expect(edit(SetDuplicateRuleStatus, 'Account.R', '<actionOnInsert>Allow</actionOnInsert><isActive>true</isActive><masterLabel>R</masterLabel>', { api_names: 'Account.R', active: 'false' }))
    .toContain('<actionOnInsert>Allow</actionOnInsert><isActive>false</isActive><masterLabel>R</masterLabel>')
})

it('opens a profile, and makes one record type the default of its object', () => {
  const type = (name: string, isDefault: boolean) =>
    `<recordTypeVisibilities><default>${isDefault}</default><recordType>${name}</recordType><visible>true</visible></recordTypeVisibilities>`
  const xml = edit(ProfileGrantAllAccess, 'Admin', '<tabVisibilities><tab>T</tab><visibility>Hidden</visibility></tabVisibilities>'
    + type('A.One', true) + type('A.Two', false) + type('B.One', true), { record_types: [{ record_type: 'A.Two', default: true }] })
  expect(xml).toContain(type('A.One', false) + type('A.Two', true) + type('B.One', true))
  expect(xml).toContain('<visibility>DefaultOn</visibility>')
})

it('makes a record type that says nothing about it no default, whatever the order', () => {
  const type = (name: string, isDefault: boolean) => `<recordTypeVisibilities><default>${isDefault}</default><personAccountDefault>${isDefault}</personAccountDefault>`
    + `<recordType>${name}</recordType><visible>true</visible></recordTypeVisibilities>`
  const chosen = { record_type: 'A.Two', default: true, person_account_default: true }
  for (const rows of [[{ record_type: 'A.One' }, chosen], [chosen, { record_type: 'A.One', default: false }]]) {
    expect(edit(ProfileGrantAllAccess, 'Admin', type('A.One', true) + type('A.Two', false), { record_types: rows })).toContain(type('A.One', false) + type('A.Two', true))
  }
})

it("gives access to the profiles of every option, and fills in CumulusCI's tokens", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(directory, 'package.xml'), writeManifest({ CustomObject: ['{managed}A__c', '{namespaced_org}B__c'], Profile: ['Listed'] }, '60.0'))
  const profile = (record: string) => `<Profile><recordTypeVisibilities><default>false</default><recordType>${record}</recordType><visible>false</visible></recordTypeVisibilities></Profile>`
  const { org, received, close } = await metadataOrg({ retrieved: Object.fromEntries(['One', 'Two', 'Listed'].map(name => [`profiles/${name}.profile`, profile('ns__A__c.R')])) })
  try {
    const result = await new ProfileGrantAllAccess({ projectDir: directory, org } as never, {
      api_names: 'One', profile_name: 'Two', package_xml: 'package.xml', record_types: [{ record_type: '{managed}A__c.R' }], namespace_inject: 'ns', managed: true, namespaced_org: false,
    } as never).run()
    expect(result.data?.changed).toEqual(expect.arrayContaining(['One', 'Two', 'Listed']))
    const request = received.find(({ body }) => /<retrieve\b/.test(body))!.body
    for (const name of ['ns__A__c', 'B__c', 'One', 'Two', 'Listed']) expect(request).toContain(`<members>${name}</members>`)
  } finally {
    await close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('retrieves and deploys with one API version', async () => {
  const { org, received, close } = await metadataOrg({ retrieved: { 'layouts/L.layout': '<Layout/>' } })
  const run = (api_version?: string | number | null) => new AddRelatedLists({ projectDir: '.', org } as never, { api_names: 'L', related_list: 'X', api_version } as never).run()
  try {
    for (const [given, used] of [[58, '58.0'], ['59.0', '59.0'], [null, '64.0']] as const) {
      received.length = 0
      expect((await run(given)).success).toBe(true)
      expect(received.find(({ body }) => /<retrieve\b/.test(body))!.body).toContain(`<version>${used}</version>`)
      const deployed = await deployedFiles(received.find(request => isDeploy(request) && request.body.includes('ZipFile'))!)
      expect(deployed['package.xml']).toContain(`<version>${used}</version>`)
    }
    expect((await run('latest')).error).toMatchObject({ code: 'INVALID_OPTIONS' })
    const old = { picklists: 'A__c.P__c', entries: [{ fullName: 'X' }], api_version: 37 }
    expect((await new AddPicklistEntries({ projectDir: '.', org } as never, old as never).run()).error?.message).toContain('Set api_version to 38.0 or later.')
  } finally {
    await close()
  }
})

it('places a layout field beside another, in an empty column, or not at all when the layout has it', () => {
  const xml = edit(AddFieldsToPageLayout, 'L',
    '<layoutSections><layoutColumns><layoutItems><field>Name</field></layoutItems></layoutColumns><layoutColumns/></layoutSections>',
    { api_names: 'L', fields: [{ api_name: 'Name' }, { api_name: 'X', read_only: true, position: [{ relative: 'before', field: 'Gone' }, { relative: 'before', field: 'Name' }] }, { api_name: 'Y' }] })
  expect(xml).toContain('<layoutColumns><layoutItems><behavior>Readonly</behavior><field>X</field></layoutItems><layoutItems><field>Name</field></layoutItems></layoutColumns>'
    + '<layoutColumns><layoutItems><behavior>Edit</behavior><field>Y</field></layoutItems></layoutColumns>')
})

it('adds a related list only to a layout that lacks it', () => {
  const list = '<relatedLists><excludeButtons>New</excludeButtons><fields>NAME</fields><fields>X__c</fields><relatedList>C__c.P__c</relatedList></relatedLists>'
  const options = { api_names: 'L', related_list: 'C__c.P__c', fields: 'NAME,X__c', exclude_buttons: 'New' }
  expect(edit(AddRelatedLists, 'L', '<layoutSections/>', options)).toContain(list)
  expect(edit(AddRelatedLists, 'L', list, { ...options, fields: 'Other__c' })).toContain(`<Layout xmlns="http://soap.sforce.com/2006/04/metadata">${list}</Layout>`)
})

it('puts a record action first or last, and numbers the actions again', () => {
  const item = (name: string, order: number) => `<platformActionListItems><actionName>${name}</actionName><actionType>QuickAction</actionType><sortOrder>${order}</sortOrder></platformActionListItems>`
  const list = (items: string) => `<platformActionList><actionListContext>Record</actionListContext>${items}</platformActionList>`
  const add = (body: string, options: object) => edit(AddRecordPlatformActionListItem, 'L', body, { api_names: 'L', action_type: 'QuickAction', action_name: 'B', ...options })
  expect(add('<layoutSections/>', {})).toContain(list(item('B', 0)))
  expect(add(list(item('A', 0)), {})).toContain(list(item('A', 0) + item('B', 1)))
  expect(add(list(item('A', 0)), { place_first: true })).toContain(list(item('B', 0) + item('A', 1)))
  expect(add(list(item('A', 0) + item('B', 1)), { place_first: true })).toContain(list(item('A', 0) + item('B', 1)))
})

it('moves an available field into a field set, and keeps the ones it shows', () => {
  const field = (tag: string, name: string) => `<${tag}><field>${name}</field><isFieldManaged>false</isFieldManaged><isRequired>false</isRequired></${tag}>`
  const set = `<fieldSets><fullName>S</fullName>${field('availableFields', 'X__c')}${field('displayedFields', 'Name')}</fieldSets>`
  expect(edit(AddFieldsToFieldSet, 'A__c', set, { field_set: 'A__c.S', fields: ['Name', 'X__c', 'Owner.Name'] }))
    .toContain(`<fieldSets><fullName>S</fullName>${['Name', 'X__c', 'Owner.Name'].map(name => field('displayedFields', name)).join('')}</fieldSets>`)
  expect(() => edit(AddFieldsToFieldSet, 'A__c', set, { field_set: 'A__c.Gone', fields: 'Name' })).toThrow('There is no field set A__c.Gone.')
})

it('replaces help text only when told to', () => {
  const fields = '<fields><fullName>X__c</fullName><inlineHelpText>Old</inlineHelpText></fields><fields><fullName>Y__c</fullName></fields>'
  const help = (overwrite: boolean) => edit(SetFieldHelpText, 'A__c', fields,
    { overwrite, fields: [{ api_name: 'A__c.X__c', help_text: 'New' }, { api_name: 'A__c.Y__c', help_text: 'Y' }, { api_name: 'B__c.X__c', help_text: 'Other' }] })
  const result = (text: string) => `<fields><fullName>X__c</fullName><inlineHelpText>${text}</inlineHelpText></fields><fields><fullName>Y__c</fullName><inlineHelpText>Y</inlineHelpText></fields></CustomObject>`
  expect(help(false)).toContain(result('Old'))
  expect(help(true)).toContain(result('New'))
})

it('turns object settings on and off, and refuses one that does not exist', () => {
  expect(edit(SetObjectSettings, 'A__c', '<enableFeeds>false</enableFeeds><enableReports>true</enableReports>', { api_names: 'A__c', enable: 'Feeds,Search', disable: 'Reports' }))
    .toContain('<enableFeeds>true</enableFeeds><enableReports>false</enableReports><enableSearch>true</enableSearch>')
  expect(() => edit(SetObjectSettings, 'A__c', '', { api_names: 'A__c', enable: 'Fees' })).toThrow('Activities')
  expect(() => edit(SetObjectSettings, 'A__c', '', { api_names: 'A__c' })).toThrow('Set enable or disable.')
})

it('sets the text of the first element with a tag, or adds one', () => {
  const set = (body: string) => edit(UpdateMetadataFirstChildText, 'A__c', body, { metadata_type: 'CustomObject', api_names: 'A__c', tag: 't', value: 'new' })
  expect(set('<t>1</t><t>2</t>')).toContain('<t>new</t><t>2</t></CustomObject>')
  expect(set('<label>A</label>')).toContain('<label>A</label><t>new</t></CustomObject>')
})

it('adds login IP ranges once, whichever way an address is written', () => {
  const range = (start: string, end: string) => `<loginIpRanges><endAddress>${end}</endAddress><startAddress>${start}</startAddress></loginIpRanges>`
  const existing = range('2001:db8::1', '2001:db8::fe')
  const add = (ranges: object[], replace = false) => edit(AddIPRanges, 'Admin', existing, { api_names: 'Admin', ranges, replace })
  expect(add([{ network: '2001:0db8:0::/120' }, { network: '13.108.0.0/14' }, { network: '10.1.2.3/32' }]))
    .toContain(`${existing}${range('13.108.0.1', '13.111.255.254')}${range('10.1.2.3', '10.1.2.3')}</Profile>`)
  expect(add([{ start_address: '10.0.0.1', end_address: '10.0.0.9' }], true)).toContain(`metadata">${range('10.0.0.1', '10.0.0.9')}</Profile>`)
  expect(() => add([{ network: '10.0.0.1/8' }])).toThrow('10.0.0.1/8 is not a network')
  expect(() => add([{ start_address: '10.0.0.1' }])).toThrow('Each range needs start_address and end_address')
})

it('changes every component for *, finds a name that Salesforce encodes, and deploys only what changed', async () => {
  const layout = (list: string) => `<Layout><relatedLists><relatedList>${list}</relatedList></relatedLists></Layout>`
  const { org, received, close } = await metadataOrg({ retrieved: { 'layouts/A-One %28Main%29.layout': layout('Other'), 'layouts/A-Two.layout': layout('X') } })
  const run = (api_names: string) => new AddRelatedLists({ projectDir: '.', org } as never, { api_names, related_list: 'X' } as never).run()
  try {
    for (const names of ['*', 'A-One (Main)']) expect(await run(names)).toMatchObject({ success: true, data: { changed: ['A-One (Main)'] } })
    const deployed = await Promise.all(received.filter(request => isDeploy(request) && request.body.includes('ZipFile')).map(deployedFiles))
    expect(deployed.map(files => Object.keys(files).sort())).toEqual(Array(2).fill(['layouts/A-One %28Main%29.layout', 'package.xml']))
    expect((await run('A-Gone')).error).toMatchObject({ code: 'RETRIEVE_FAILED', message: 'Salesforce did not return the Layout A-Gone.' })
  } finally {
    await close()
  }
})
