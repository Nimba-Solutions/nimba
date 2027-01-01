import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import yaml from 'js-yaml'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CaptureSampleData } from '../src/tasks/capture-sample-data.js'
import { writeFiles } from './metadata.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

type Field = { name: string; type?: string; referenceTo?: string[]; nillable?: boolean; createable?: boolean; updateable?: boolean; custom?: boolean }
type Schema = Record<string, { fields: Field[]; rows?: object[]; custom?: boolean }>
const lookup = (name: string, target: string, more = {}): Field => ({ name, type: 'reference', referenceTo: [target], ...more })
const text = (name: string, more = {}): Field => ({ name, ...more })

/** An org in which every field is optional and createable unless it says otherwise. */
async function open(schema: Schema) {
  const server = await localOrg(({ path, soql }) => {
    if (soql) return records(...schema[/FROM (\w+)/.exec(soql)![1]!]?.rows ?? [])
    const object = /sobjects\/(\w+)\/describe$/.exec(path)?.[1]
    if (object) return { fields: schema[object]!.fields.map(field => ({ type: 'string', nillable: true, createable: true, updateable: true, defaultedOnCreate: false, defaultValue: null, custom: false, ...field })), recordTypeInfos: [] }
    if (path.includes('/tooling/')) return { sobjects: [{ name: 'Tool' }] }
    return { sobjects: Object.entries(schema).map(([name, { custom = false }]) => ({ name, custom, createable: true, queryable: true, retrieveable: true })) }
  })
  close = server.close
  const capture = (options = {}) => new CaptureSampleData({ projectDir, org: server.org, logger: noopLogger } as never, { dataset: 'qa', ...options }).run()
  const captured = () => server.received.flatMap(({ soql }) => soql && !soql.endsWith('LIMIT 1') ? [soql] : [])
  return { capture, captured, read: (kind: string) => readFile(join(projectDir, `datasets/qa/qa.${kind}`), 'utf8') }
}
const mappingIn = (content: string) => yaml.load(content) as Record<string, { fields: string[]; lookups?: object }>

it('captures every object with records by default, in an order that loads again', async () => {
  const { capture, read } = await open({
    Contact: { fields: [text('LastName'), text('Total', { createable: false }), lookup('AccountId', 'Account'), lookup('OwnerId', 'User')], rows: [{ Id: '003A', LastName: 'Ann', AccountId: '001A' }] },
    Account: { fields: [text('Name'), lookup('ParentId', 'Account')], rows: [{ Id: '001A', Name: 'Acme', ParentId: null }] },
    Lead: { fields: [text('LastName')] },
    AccountShare: { fields: [text('Level')], rows: [{ Id: '00rA' }] },
    Tool: { fields: [text('Name')], rows: [{ Id: '0ToA' }] },
    Attachment: { fields: [text('Body', { type: 'base64' })], rows: [{ Id: '00PA' }] },
    User: { fields: [text('Username')], rows: [{ Id: '005A' }] },
  })
  expect((await capture()).data).toEqual({ captured: { 'Insert Account': 1, 'Insert Contact': 1 } })
  const mapping = mappingIn(await read('mapping.yml'))
  expect(Object.keys(mapping)).toEqual(['Insert Account', 'Insert Contact'])
  expect(mapping).toEqual({
    'Insert Account': { sf_object: 'Account', fields: ['Name'], lookups: { ParentId: { table: ['Account'], after: 'Insert Account' } } },
    'Insert Contact': { sf_object: 'Contact', fields: ['LastName'], lookups: { AccountId: { table: ['Account'] } } },
  })
  expect(await read('dataset.sql')).toContain(`INSERT INTO "Contact" VALUES('Contact-1','Ann','Account-1');`)
  expect(await read('extract.yml')).toContain('OBJECTS(ALL)')
})

it('captures what the definition names, the fields that a new record needs, and the records those point to', async () => {
  await writeFiles(projectDir, { 'only.yml': `
version: 1
extract:
  OBJECTS(CUSTOM): { fields: FIELDS(CUSTOM) }
  contact: { fields: [lastname], where: "LastName = 'Ann'" }` })
  const { capture, captured, read } = await open({
    Contact: { fields: [text('LastName'), text('Phone'), lookup('AccountId', 'Account', { nillable: false })], rows: [{ Id: '003A', LastName: 'Ann', AccountId: '001A' }] },
    Account: { fields: [text('Name', { nillable: false }), text('Phone')], rows: [{ Id: '001A', Name: 'Acme' }] },
    Case: { fields: [text('Subject')], rows: [{ Id: '500A' }] },
    Thing__c: { custom: true, fields: [text('Name'), text('Size__c', { custom: true })], rows: [{ Id: 'a01A', Size__c: 'big' }] },
  })
  expect((await capture({ extraction_definition: 'only.yml' })).success).toBe(true)
  expect(captured()).toHaveLength(3)
  expect(captured()).toContainEqual(expect.stringMatching(/FROM Contact WHERE .*LastName = 'Ann'/))
  expect(captured()).toContainEqual(expect.stringMatching(/FROM Account WHERE .*Name != 'Sample Account for Entitlements'/))
  const mapping = mappingIn(await read('mapping.yml'))
  expect(Object.values(mapping).map(({ fields }) => fields).toSorted()).toEqual([['LastName'], ['Name'], ['Size__c']])
  expect(await read('mapping.yml')).not.toContain('soql_filter')
  expect(await read('extract.yml')).toContain('contact:')
})

it('leaves out a record that cannot load without one that is not captured, and clears a lookup that can be empty', async () => {
  const { capture, read } = await open({
    Account: { fields: [text('Name'), lookup('ParentId', 'Account')], rows: [{ Id: '001A', Name: 'Acme', ParentId: '001Gone' }] },
    Asset: { fields: [text('Name'), lookup('AccountId', 'Account', { nillable: false })], rows: [{ Id: '02iA', Name: 'Kept', AccountId: '001A' }, { Id: '02iB', Name: 'Lost', AccountId: '001Gone' }] },
    Part: { fields: [text('Name'), lookup('AssetId', 'Asset', { nillable: false })], rows: [{ Id: '0PaA', Name: 'Lost too', AssetId: '02iB' }] },
    Badge: { fields: [text('Name'), lookup('UserId', 'User', { nillable: false })], rows: [{ Id: '0BaA', Name: 'Never', UserId: '005A' }] },
  })
  expect((await capture()).data).toEqual({ captured: { 'Insert Account': 1, 'Insert Asset': 1, 'Insert Part': 0 } })
  const script = await read('dataset.sql')
  expect(script).toContain(`VALUES('Account-1','Acme','')`)
  expect(script).toContain(`VALUES('Asset-1','Kept','Account-1')`)
  expect(script).not.toContain('Lost')
})

it('leaves out a lookup that would need an update that Salesforce does not allow', async () => {
  const { capture, read } = await open({ Folder: { fields: [text('Name'), lookup('ParentId', 'Folder', { updateable: false })], rows: [{ Id: '00lA', Name: 'Top', ParentId: null }] } })
  expect((await capture()).success).toBe(true)
  expect(mappingIn(await read('mapping.yml'))).toEqual({ 'Insert Folder': { sf_object: 'Folder', fields: ['Name'] } })
})

it('puts the loading rules in the mapping', async () => {
  await writeFiles(projectDir, { 'datasets/qa/qa.load.yml': `
- { sf_object: Account, api: rest, batch_size: 5, load_after: Zone__c }
- { sf_object: account, api: bulk, priority: high }
- { sf_object: Zone__c, api: smart, anchor_date: 2024-02-03 }` })
  const { capture, read } = await open({
    Account: { fields: [text('Name')], rows: [{ Id: '001A', Name: 'Acme' }] },
    Zone__c: { custom: true, fields: [text('Name')], rows: [{ Id: 'a01A', Name: 'North' }] },
  })
  expect((await capture()).error).toBeUndefined()
  const mapping = mappingIn(await read('mapping.yml'))
  expect(Object.entries(mapping)).toEqual([
    ['Insert Zone__c', { sf_object: 'Zone__c', api: 'smart', anchor_date: '2024-02-03', fields: ['Name'] }],
    ['Insert Account', { sf_object: 'Account', api: 'bulk', batch_size: 5, fields: ['Name'] }],
  ])
})

it.each([
  ['extract: { OBJECTS(ALL): { where: "Name != null" } }', 'Only a single object can have a where.'],
  ['extract: { OBJECTS(MOST): {} }', 'OBJECTS(CUSTOM)'],
  ['extract: { Account: { fields: [Nam] } }', 'Account.Nam does not exist'],
])('refuses a definition such as %s, and writes no dataset', async (definition, message) => {
  await writeFiles(projectDir, { 'datasets/qa/qa.extract.yml': definition })
  const { capture, read } = await open({ Account: { fields: [text('Name')], rows: [{ Id: '001A' }] } })
  expect((await capture()).error).toMatchObject({ code: 'INVALID_EXTRACTION', message: expect.stringContaining(message) })
  await expect(read('dataset.sql')).rejects.toMatchObject({ code: 'ENOENT' })
})
