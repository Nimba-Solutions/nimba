import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runInFile } from '../src/datasets/dataset.js'
import { LoadDataset } from '../src/tasks/load-dataset.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  vi.useRealTimers()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const objects: Record<string, Record<string, string>> = {
  Account: { Name: 'string', LastName: 'string', ParentId: 'reference', RecordTypeId: 'reference', Partner: 'boolean', Ext__c: 'string' },
  Contact: { LastName: 'string', AccountId: 'reference', ReportsToId: 'reference', ns__Level__c: 'string', Born__c: 'date', Seen__c: 'datetime' },
}
const recordTypes = (persons: boolean) => records({ Id: '012T', DeveloperName: 'Partner', IsPersonType: false },
  ...persons ? [{ Id: '012TP', DeveloperName: 'Client', IsPersonType: true }, { Id: '012T', DeveloperName: 'Client', IsPersonType: false }] : [])

/** Load a dataset into an org that has the records in `found`, numbers records as it creates them, and refuses the names in `refuse`. */
async function load(mapping: string, sql: string, { refuse = [] as string[], found = [] as object[], persons = false, options = {} } = {}) {
  await mkdir(join(projectDir, 'datasets'), { recursive: true })
  await writeFile(join(projectDir, 'datasets/mapping.yml'), mapping)
  await writeFile(join(projectDir, 'datasets/sample.sql'), sql)
  let created = 0
  const server = await localOrg(({ method, path, soql, body }) => {
    if (soql) return soql.includes('FROM RecordType') ? recordTypes(persons) : records(...found)
    const object = /sobjects\/(\w+)\/describe$/.exec(path)?.[1]
    if (object) return { fields: Object.entries({ ...objects[object]!, ...persons && { IsPersonAccount: 'boolean' } })
      .map(([name, type]) => ({ name, type, createable: true, updateable: true, externalId: name === 'Ext__c', idLookup: false })) }
    if (method === 'GET') return { sobjects: Object.keys(objects).map(name => ({ name })) }
    return body.records.map((record: Record<string, string>) => refuse.includes(record.Name ?? '')
      ? { success: false, errors: [{ statusCode: 'BAD', message: 'No.' }] } : { success: true, id: record.id ?? `new${++created}`, errors: [] })
  })
  close = server.close
  const result = await new LoadDataset({ projectDir, org: server.org } as never, options).run()
  const sent = server.received.filter(request => request.method !== 'GET')
  const writes = sent.map(({ method, body }) => [method, ...body.records.map(({ attributes, ...record }: Record<string, unknown>) => record)])
  return { result, writes, paths: sent.map(({ path }) => path) }
}

const accounts = `CREATE TABLE "Account" (id INTEGER NOT NULL, "Name" VARCHAR(255), "ParentId" VARCHAR(255), "Partner" VARCHAR(255), "RecordTypeId" VARCHAR(255), PRIMARY KEY (id));
INSERT INTO "Account" VALUES(1,'Child','2','false','');
INSERT INTO "Account" VALUES(2,'It''s; a parent','','true','012S');
CREATE TABLE "Account_rt_mapping" (record_type_id VARCHAR(18) NOT NULL, developer_name VARCHAR(255), PRIMARY KEY (record_type_id));
INSERT INTO "Account_rt_mapping" VALUES('012S','Partner');`
const contacts = `CREATE TABLE "Contact" (id INTEGER NOT NULL, "LastName" VARCHAR(255), "Level__c" VARCHAR(255), account_id VARCHAR(255), PRIMARY KEY (id));
INSERT INTO "Contact" VALUES(1,'Smith','','2');
INSERT INTO "Contact" VALUES(2,'Jones','High','1');`
const script = `BEGIN TRANSACTION;\n${accounts}\n${contacts}\nCOMMIT;`

it('loads parents first, and fills in lookups inside one object afterwards', async () => {
  const { result, writes } = await load(`
Accounts: { sf_object: Account, fields: [Name, Partner, RecordTypeId], lookups: { ParentId: { table: Account } } }
Contacts: { sf_object: Contact, api: REST, batch_size: 1, fields: { LastName: LastName, Level__c: Level__c }, lookups: { AccountId: { table: Account } } }
`, script, { options: { namespace_inject: 'ns' } })
  expect(result.error).toBeUndefined()
  expect(writes).toEqual([
    ['POST', { Name: 'Child', Partner: false }, { Name: "It's; a parent", Partner: true, RecordTypeId: '012T' }],
    ['PATCH', { id: 'new1', ParentId: 'new2' }],
    ['POST', { LastName: 'Jones', ns__Level__c: 'High', AccountId: 'new1' }],
    ['POST', { LastName: 'Smith', AccountId: 'new2' }],
  ])
})

it('fails after a refused record, reports the ones it wrote, and loads nothing that follows', async () => {
  const { result, writes } = await load(`
Accounts: { sf_object: Account, fields: [Name] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account } } }
`, script, { refuse: ['Child'] })
  expect(result).toMatchObject({ success: false, error: { code: 'PARTIAL_WRITE' }, data: { writes: [{ object: 'Account', written: ['new1'], refused: 1, errors: ['BAD: No.'] }] } })
  expect(writes).toHaveLength(1)
})

it('loads only the rows a step filters for, with the record type it names', async () => {
  const { writes } = await load(`
Partners: { sf_object: Account, record_type: Partner, filters: ["Partner = 'true'"], fields: { Name: Name }, static: { Partner: true } }
`, script)
  expect(writes).toEqual([['POST', { Name: "It's; a parent", Partner: true, RecordTypeId: '012T' }]])
})

it('reports everything the org or the dataset lacks, before it writes', async () => {
  const { result, writes } = await load(`
Accounts: { sf_object: Account, fields: [Name, Nope__c] }
Contacts: { sf_object: Contact, fields: { LastName: surname }, lookups: { AccountId: { table: Household } } }
Things: { sf_object: Thing__c }
`, script)
  expect(result.error).toMatchObject({ code: 'INVALID_MAPPING' })
  for (const part of ['Account.Nope__c does not exist', 'no column surname', 'refers to Household', 'no object Thing__c']) expect(result.error?.message).toContain(part)
  expect(writes).toEqual([])
})

it('refuses a mapping that asks for something it does not do', async () => {
  const { result } = await load('Accounts: { sf_object: Account, action: select, fields: [Name] }', script)
  expect(result.error).toMatchObject({ code: 'INVALID_MAPPING', message: expect.stringContaining('action') })
})

it.each([
  ['an upsert without a key', 'action: upsert', 'needs an update_key'],
  ['a key without an upsert', 'update_key: Name', 'Only an upsert'],
  ['a key that is not loaded', 'action: etl_upsert, update_key: Partner', 'Partner is not one of the fields'],
  ['two keys that Salesforce would match', "action: upsert, update_key: 'Name, Ext__c'", 'Use etl_upsert'],
  ['a key that Salesforce cannot match', 'action: upsert, update_key: Name', 'Salesforce cannot find a record by Account.Name'],
])('refuses %s', async (_case, settings, message) => {
  const { result, writes } = await load(`Accounts: { sf_object: Account, ${settings}, fields: { Name: Name, Ext__c: Name } }`, script)
  expect(result.error).toMatchObject({ code: 'INVALID_MAPPING', message: expect.stringContaining(message) })
  expect(writes).toEqual([])
})

it('refuses a lookup to a row that is not loaded, before it writes', async () => {
  const { result, writes } = await load(`
Partners: { sf_object: Account, filters: ["Partner = 'true'"], fields: [Name] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account } } }
`, script)
  expect(result.error).toMatchObject({ code: 'INVALID_MAPPING', message: 'Contacts: 1 row(s) have a AccountId that is no loaded row of Account, such as 1.' })
  expect(writes).toEqual([])
})

it.each(['upsert', 'smart_upsert'])('lets Salesforce match an external ID for %s, and uses the IDs it answers with', async action => {
  const { result, writes, paths } = await load(`
Accounts: { sf_object: Account, action: ${action}, update_key: ext__c, fields: { Ext__c: Name } }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account } } }
`, script)
  expect(result.error).toBeUndefined()
  expect(paths[0]).toMatch(/composite\/sobjects\/Account\/Ext__c$/)
  expect(writes).toEqual([
    ['PATCH', { Ext__c: 'Child' }, { Ext__c: "It's; a parent" }],
    ['POST', { LastName: 'Jones', AccountId: 'new1' }, { LastName: 'Smith', AccountId: 'new2' }],
  ])
})

it('updates the records it matches by any fields, and inserts the rest', async () => {
  const mapping = `
Accounts: { sf_object: Account, action: etl_upsert, update_key: [Name, Partner], fields: [Name, Partner] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account } } }
`
  const { result, writes } = await load(mapping, script, { found: [{ Id: '001X', Name: 'Child', Partner: false }, { Id: '001Y', Name: "It's; a parent", Partner: false }] })
  expect(result.error).toBeUndefined()
  expect(writes).toEqual([
    ['PATCH', { id: '001X', Name: 'Child', Partner: false }],
    ['POST', { Name: "It's; a parent", Partner: true }],
    ['POST', { LastName: 'Jones', AccountId: '001X' }, { LastName: 'Smith', AccountId: 'new1' }],
  ])
})

it('stops when a key matches two records, and still reports what it wrote before', async () => {
  const { result, writes } = await load(`
Contacts: { sf_object: Contact, fields: [LastName] }
Accounts: { sf_object: Account, action: etl_upsert, update_key: Name, fields: [Name] }
`, script, { found: [{ Id: '001X', Name: 'Child' }, { Id: '001Y', Name: 'Child' }] })
  expect(result).toMatchObject({ success: false, error: { code: 'AMBIGUOUS_KEY' }, data: { writes: [{ object: 'Contact', written: ['new1', 'new2'] }] } })
  expect(writes).toHaveLength(1)
})

it('moves dates by the days since the anchor date', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 11, 12) })
  const { writes } = await load('Events: { sf_object: Contact, anchor_date: 2026-01-01, fields: [LastName, Born__c, Seen__c] }', `
CREATE TABLE "Contact" (id INTEGER PRIMARY KEY, "LastName" VARCHAR(255), "Born__c" VARCHAR(255), "Seen__c" VARCHAR(255));
INSERT INTO "Contact" VALUES(1,'A','2025-12-30','2026-02-20T23:15:00.000+0000');`)
  expect(writes).toEqual([['POST', { LastName: 'A', Born__c: '2026-01-09', Seen__c: '2026-03-02T23:15:00.000+0000' }]])
})

it('loads from a SQLite file and leaves the file as it was, and refuses other databases', async () => {
  const file = join(projectDir, 'data.db')
  runInFile(file, script)
  const before = await readFile(file)
  const mapping = 'Accounts: { sf_object: Account, fields: [Name] }'
  expect((await load(mapping, '', { options: { database_url: 'sqlite:///data.db' } })).writes).toEqual([['POST', { Name: 'Child' }, { Name: "It's; a parent" }]])
  expect(await readFile(file)).toEqual(before)
  await close()
  const { result } = await load(mapping, '', { options: { database_url: 'postgresql://user:secret@host/db' } })
  expect(result.error).toMatchObject({ code: 'NOT_SUPPORTED', message: expect.not.stringContaining('secret') })
})

const people = `
CREATE TABLE "Account" (id VARCHAR(255) PRIMARY KEY, "Name" VARCHAR(255), "LastName" VARCHAR(255), "RecordTypeId" VARCHAR(255), "IsPersonAccount" VARCHAR(255));
INSERT INTO "Account" VALUES('Account-1','','Lee','012P','true');
INSERT INTO "Account" VALUES('Account-2','Acme','','012B','false');
CREATE TABLE "Account_rt_mapping" (record_type_id VARCHAR(18) PRIMARY KEY, developer_name VARCHAR(255), is_person_type BOOLEAN);
INSERT INTO "Account_rt_mapping" VALUES('012P','Client',1);
INSERT INTO "Account_rt_mapping" VALUES('012B','Client',0);
CREATE TABLE "Contact" (id VARCHAR(255) PRIMARY KEY, "LastName" VARCHAR(255), "ReportsToId" VARCHAR(255), "AccountId" VARCHAR(255), "IsPersonAccount" VARCHAR(255));
INSERT INTO "Contact" VALUES('Contact-1','Lee','','Account-1','true');
INSERT INTO "Contact" VALUES('Contact-2','Roe','Contact-1','Account-2','false');`
const peopleMapping = `
Accounts: { sf_object: Account, fields: [Name, LastName, RecordTypeId] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account }, ReportsToId: { table: Contact } } }
`

it('loads person accounts, and points lookups at the contacts Salesforce made for them', async () => {
  const { result, writes } = await load(peopleMapping, people, { persons: true, found: [{ Id: '003P', AccountId: 'new1' }] })
  expect(result.error).toBeUndefined()
  expect(writes).toEqual([
    ['POST', { LastName: 'Lee', RecordTypeId: '012TP' }, { Name: 'Acme', RecordTypeId: '012T' }],
    ['POST', { LastName: 'Roe', AccountId: 'new2' }],
    ['PATCH', { id: 'new3', ReportsToId: '003P' }],
  ])
})

it('refuses person accounts for an org that does not allow them', async () => {
  const { result, writes } = await load(peopleMapping.replace(', RecordTypeId]', ']'), people)
  expect(result.error?.message).toContain('Accounts: the dataset has person accounts, and the org does not allow them.')
  expect(writes).toEqual([])
})
