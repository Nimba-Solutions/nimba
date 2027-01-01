import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ExtractDataset } from '../src/tasks/extract-dataset.js'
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

const fields: Record<string, Record<string, string>> = {
  Account: { Name: 'string', ParentId: 'reference', RecordTypeId: 'reference', Active__c: 'boolean', Score__c: 'double', Since__c: 'date', Seen__c: 'datetime' },
  Contact: { LastName: 'string', AccountId: 'reference' },
}
const accounts = [
  { Id: '001A', Name: "O'Hara;\nand sons", ParentId: '001B', RecordTypeId: '012S', Active__c: true, Score__c: 1.5, Since__c: '2024-02-28', Seen__c: '2024-02-28T23:30:00.000+0000' },
  { Id: '001B', Name: 'Parent', ParentId: null, RecordTypeId: null, Active__c: false, Score__c: null, Since__c: null, Seen__c: null },
]
const contacts = [{ Id: '003A', LastName: 'Smith', AccountId: '001B' }]

/** An org that has these records, and that numbers the ones it is sent. */
async function open({ people = false, found = { Account: accounts as object[], Contact: contacts as object[] } } = {}) {
  let created = 0
  const server = await localOrg(({ method, path, soql, body }) => {
    if (soql?.includes('FROM RecordType')) return records({ Id: soql.includes('Contact') ? '012C' : '012S', DeveloperName: 'Partner', ...people && { IsPersonType: false } })
    if (soql) return records(...found[/FROM (\w+)/.exec(soql)![1] as 'Account'])
    const object = /sobjects\/(\w+)\/describe$/.exec(path)?.[1]
    const all = { ...fields[object ?? ''], ...people && { IsPersonAccount: 'boolean' } }
    if (object) return { fields: Object.entries(all).map(([name, type]) => ({ name, type, createable: true, updateable: true })) }
    if (method === 'GET') return { sobjects: Object.keys(fields).map(name => ({ name })) }
    return body.records.map((record: { id?: string }) => ({ success: true, id: record.id ?? `new${++created}`, errors: [] }))
  })
  close = server.close
  return server
}
const mapping = `
Accounts: { sf_object: Account, fields: [Name, RecordTypeId, Active__c, Score__c, Since__c, Seen__c], lookups: { ParentId: { table: Account } } }
Contacts: { sf_object: Contact, fields: { LastName: last_name }, lookups: { AccountId: { table: Account, key_field: account_id } } }
`
const capture = async (yaml: string, org: Awaited<ReturnType<typeof open>>['org'], options = {}) => {
  await writeFile(join(projectDir, 'mapping.yml'), yaml)
  return new ExtractDataset({ projectDir, org } as never, { mapping: 'mapping.yml', sql_path: 'data.sql', ...options }).run()
}

it('captures records that load again with the same values, record types and lookups', async () => {
  const { org, received } = await open()
  const result = await capture(mapping, org)
  expect(result).toMatchObject({ success: true, data: { captured: { Accounts: 2, Contacts: 1 } } })
  expect((await new LoadDataset({ projectDir, org } as never, { mapping: 'mapping.yml', sql_path: 'data.sql' }).run()).error).toBeUndefined()
  const written = received.filter(({ method }) => method !== 'GET').flatMap(({ body }) => body.records.map(({ attributes, ...record }: Record<string, unknown>) => record))
  expect(written).toEqual([
    { Name: "O'Hara;\nand sons", RecordTypeId: '012S', Active__c: true, Score__c: '1.5', Since__c: '2024-02-28', Seen__c: '2024-02-28T23:30:00.000+0000' },
    { Name: 'Parent', Active__c: false },
    { id: 'new1', ParentId: 'new2' },
    { LastName: 'Smith', AccountId: 'new2' },
  ])
})

it('writes dates as they would be on the anchor date', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2024, 2, 1, 12) })
  const { org } = await open()
  await capture(mapping.replace('fields: [Name', 'anchor_date: 2020-03-02, fields: [Name'), org)
  expect(await readFile(join(projectDir, 'data.sql'), 'utf8')).toContain(`'2020-02-29','2020-02-29T23:30:00.000+0000'`)
})

it('adds the records to a SQLite file, and leaves the file alone when it has the table already', async () => {
  const { org } = await open()
  const options = { database_url: 'sqlite:///data.db' }
  expect((await capture(mapping, org, options)).error).toBeUndefined()
  expect((await new LoadDataset({ projectDir, org } as never, { mapping: 'mapping.yml', ...options }).run()).error).toBeUndefined()
  const before = await readFile(join(projectDir, 'data.db'))
  expect((await capture(mapping, org, options)).error).toMatchObject({ code: 'INVALID_DATASET' })
  expect(await readFile(join(projectDir, 'data.db'))).toEqual(before)
})

it('fails, and writes no dataset, when a lookup points to a record that was not captured', async () => {
  const { org } = await open({ found: { Account: [accounts[0]!], Contact: contacts } })
  expect((await capture(mapping, org)).error).toMatchObject({ code: 'INCOMPLETE_DATASET', message: expect.stringContaining('Accounts: ParentId of 001A') })
  await expect(readFile(join(projectDir, 'data.sql'))).rejects.toThrow()
})

it('asks only for the records a step names, and marks their record type', async () => {
  const { org, received } = await open({ found: { Account: [{ Id: '001A', Name: 'A' }], Contact: [] } })
  await capture("Accounts: { sf_object: Account, record_type: Partner, soql_filter: \"WHERE Name = 'A' OR Name = 'B'\", fields: [Name] }", org)
  expect(received.at(-1)?.soql).toBe("SELECT Id, Name FROM Account WHERE RecordType.DeveloperName = 'Partner' AND (Name = 'A' OR Name = 'B')")
  expect(await readFile(join(projectDir, 'data.sql'), 'utf8')).toContain(`INSERT INTO "Account" VALUES('Account-1','A','Partner');`)
})

it('marks person accounts, and leaves out the name that Salesforce makes for them', async () => {
  const { org } = await open({ people: true, found: { Account: [{ Id: '001A', Name: 'Ann Lee', IsPersonAccount: true }, { Id: '001B', Name: 'Acme', IsPersonAccount: false }], Contact: [] } })
  await capture('Accounts: { sf_object: Account, fields: [Name] }', org)
  const script = await readFile(join(projectDir, 'data.sql'), 'utf8')
  expect(script).toContain(`VALUES('Account-1','','true')`)
  expect(script).toContain(`VALUES('Account-2','Acme','false')`)
})

it('leaves out what the org lacks when drop_missing_schema is set', async () => {
  const { org } = await open()
  const result = await capture('A: { sf_object: Account, fields: [Name, Nope__c] }\nB: { sf_object: Thing__c, fields: [Name] }\nC: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account }, Thing__c: { table: Thing__c } } }', org, { drop_missing_schema: true })
  expect(result.error).toBeUndefined()
  const script = await readFile(join(projectDir, 'data.sql'), 'utf8')
  expect(script).toContain(`'Smith'`)
  expect(script).not.toMatch(/Nope__c|Thing__c/)
})

it('names everything the org lacks, before it asks for records', async () => {
  const { org, received } = await open()
  const result = await capture('A: { sf_object: Account, fields: [Nope__c], lookups: { ParentId: { table: Household } } }\nB: { sf_object: Thing__c, table: Account }', org)
  for (const part of ['Account.Nope__c does not exist', 'refers to Household', 'no object Thing__c', 'More than one step uses the table Account']) expect(result.error?.message).toContain(part)
  expect(received.filter(({ soql }) => soql)).toEqual([])
})
