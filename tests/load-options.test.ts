import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runInFile } from '../src/datasets/dataset.js'
import { LoadDataset } from '../src/tasks/load-dataset.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})
const write = async (path: string, text: string) => {
  await mkdir(dirname(join(projectDir, path)), { recursive: true })
  await writeFile(join(projectDir, path), text)
}

const required = { nillable: false, defaultedOnCreate: false, defaultValue: null }
const fields: Record<string, Record<string, object>> = {
  Account: { Name: required, Phone: {}, Ext__c: { externalId: true } },
  Contact: { LastName: required, AccountId: {}, Phone: {} },
  Task: { Subject: {}, WhatId: {} },
  Seat__c: { Account__c: required, Row__c: required },
}

/** An org that numbers the records it creates. It refuses a value of BAD, and gives no answer to one of LOST. */
async function open({ found = [] as object[], tabs = [] as string[] } = {}) {
  let created = 0
  const server = await localOrg(({ method, path, soql, ids, body }) => {
    if (soql) return soql.includes('FROM TabDefinition') ? records(...tabs.map(SobjectName => ({ SobjectName }))) : records(...soql.includes('FOR VIEW') ? [] : found)
    const object = /sobjects\/(\w+)\/describe$/.exec(path)?.[1]
    if (object) return { fields: Object.entries(fields[object]!).map(([name, more]) => ({ name, type: 'string', createable: true, updateable: true, nillable: true, ...more })) }
    if (method === 'GET') return { sobjects: Object.keys(fields).map(name => ({ name, createable: true, mruEnabled: tabs.length > 0 })) }
    if (ids) return ids.map(id => ({ success: true, id, errors: [] }))
    if (body.records.some((record: object) => Object.values(record).includes('LOST'))) return undefined
    return body.records.map((record: Record<string, string>) => Object.values(record).includes('BAD')
      ? { success: false, errors: [{ statusCode: 'NO', message: 'Bad.' }] } : { success: true, created: !record.id, id: record.id ?? `new${++created}`, errors: [] })
  })
  close = server.close
  const logged: string[] = []
  const log = (text: string) => { logged.push(text) }
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger }
  const load = (options = {}, orgName?: string) => new LoadDataset({ projectDir, org: server.org, orgName, logger } as never, options).run()
  /** What the org was told to change, in order. */
  const changes = () => server.received.filter(({ method }) => method !== 'GET').map(({ method, ids, body }) =>
    [method, ...ids ?? body.records.map(({ attributes, ...record }: Record<string, unknown>) => record)])
  return { load, changes, logged: () => logged.join('\n'), received: server.received }
}

const table = (name: string, columns: string[], ...rows: string[][]) =>
  [`CREATE TABLE "${name}" (id TEXT PRIMARY KEY, ${columns.map(column => `"${column}" TEXT`).join(', ')});`, ...rows.map(row => `INSERT INTO "${name}" VALUES (${row.map(value => `'${value}'`).join(', ')});`)].join('\n')
const people = [table('Account', ['Name'], ['A1', 'One'], ['A2', 'BAD']), table('Contact', ['LastName', 'AccountId'], ['C1', 'Lee', 'A1'], ['C2', 'Roe', 'A2'])].join('\n')
const mapping = `
Accounts: { sf_object: Account, fields: [Name] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { AccountId: { table: Account } } }
`

it('leaves out what the org lacks, and says so', async () => {
  await write('datasets/mapping.yml', `
Rooms: { sf_object: Room__c, fields: [Name] }
Accounts: { sf_object: Account, fields: [Name, Gone__c] }
Contacts: { sf_object: Contact, fields: [LastName], lookups: { Room__c: { table: Room__c }, AccountId: { table: Account, after: Rooms } } }
Tasks: { sf_object: Task, fields: [Subject], lookups: { WhatId: { table: [Account, Room__c] } } }
`)
  await write('datasets/sample.sql', [table('Room__c', ['Name'], ['R1', 'Hall']), table('Account', ['Name', 'Gone__c'], ['A1', 'One', 'x']),
    table('Contact', ['LastName', 'Room__c', 'AccountId'], ['C1', 'Lee', 'R1', 'A1']), table('Task', ['Subject', 'WhatId'], ['T1', 'Call', 'A1'], ['T2', 'Clean', 'R1'])].join('\n'))
  const { load, changes, logged } = await open()
  expect((await load()).error).toMatchObject({ code: 'INVALID_MAPPING' })
  expect(changes()).toEqual([])
  expect((await load({ drop_missing_schema: true })).error).toBeUndefined()
  expect(changes()).toEqual([
    ['POST', { Name: 'One' }], ['POST', { LastName: 'Lee', AccountId: 'new1' }], ['POST', { Subject: 'Call', WhatId: 'new1' }, { Subject: 'Clean' }],
  ])
  for (const part of ['no object Room__c', 'Account.Gone__c does not exist', 'The lookup Room__c is left out', '1 row(s) have a WhatId']) expect(logged()).toContain(part)
})

it('refuses to leave out a lookup that Salesforce requires, and names a required field that the mapping lacks', async () => {
  await write('datasets/mapping.yml', `
Accounts: { sf_object: Shop__c, table: Account, fields: [Name] }
Seats: { sf_object: Seat__c, lookups: { Account__c: { table: Account } } }
`)
  await write('datasets/sample.sql', [table('Account', ['Name']), table('Seat__c', ['Account__c'])].join('\n'))
  const { load } = await open()
  expect((await load({ drop_missing_schema: true })).error?.message).toContain('Seats: Seat__c requires Account__c, and nothing loads Account.')
  expect((await load()).error?.message).toContain('Seats: Seat__c requires Row__c, which the mapping does not load.')
})

it('goes on past refused rows, and reports each one and each lookup that is empty because of it', async () => {
  await write('datasets/mapping.yml', mapping)
  await write('datasets/sample.sql', people)
  const { load, changes, logged } = await open()
  expect(await load({ ignore_row_errors: true })).toMatchObject({
    success: true, data: {
      writes: [{ object: 'Account', written: ['new1'], refused: 1, failures: [{ record: 'Account/A2', state: 'refused', error: 'NO: Bad.' }] }, { written: ['new2', 'new3'] }],
      empty_lookups: [{ row: 'Contact/C2', field: 'Contact.AccountId', refused: 'Account/A2' }],
    },
  })
  expect(changes().at(-1)).toEqual(['POST', { LastName: 'Lee', AccountId: 'new1' }, { LastName: 'Roe' }])
  expect(logged()).toContain('insert did not finish for 1 Account record(s): Account/A2. NO: Bad.')
  expect(logged()).toContain('Contact/C2 to Account/A2')
})

it('stops at a write with no answer, even when it ignores refused rows', async () => {
  await write('datasets/mapping.yml', mapping)
  await write('datasets/sample.sql', people.replace('BAD', 'LOST'))
  const { load, changes } = await open()
  expect(await load({ ignore_row_errors: true })).toMatchObject({ success: false, error: { code: 'PARTIAL_WRITE' }, data: { writes: [{ unknown: 2 }] } })
  expect(changes()).toHaveLength(1)
})

it('undoes a failed load, the latest change first', async () => {
  await write('datasets/mapping.yml', `
Accounts: { sf_object: Account, action: etl_upsert, update_key: Name, fields: [Name, Phone] }
Contacts: { sf_object: Contact, fields: [LastName] }
`)
  await write('datasets/sample.sql', [table('Account', ['Name', 'Phone'], ['A1', 'Old', '2'], ['A2', 'New', '3']), table('Contact', ['LastName'], ['C1', 'Lee'], ['C2', 'BAD'])].join('\n'))
  const { load, changes } = await open({ found: [{ Id: '001X', Name: 'Old', Phone: null }] })
  const result = await load({ enable_rollback: true })
  expect(result).toMatchObject({ success: false, error: { code: 'PARTIAL_WRITE', message: expect.stringContaining('The rollback undid everything the load wrote.') }, data: { rollback: [{ operation: 'delete' }, { operation: 'delete' }, { operation: 'update' }] } })
  expect(changes().slice(3)).toEqual([['DELETE', 'new2'], ['DELETE', 'new1'], ['PATCH', { id: '001X', Name: 'Old', Phone: null }]])
})

it('deletes only the records that an upsert made, and does not call a write with no answer undone', async () => {
  await write('datasets/mapping.yml', `
Accounts: { sf_object: Account, action: upsert, update_key: Ext__c, fields: [Name, Ext__c] }
Contacts: { sf_object: Contact, fields: [LastName] }
`)
  await write('datasets/sample.sql', [table('Account', ['Name', 'Ext__c'], ['A1', 'One', 'e1']), table('Contact', ['LastName'], ['C1', 'LOST'])].join('\n'))
  const { load, changes } = await open()
  expect((await load({ enable_rollback: true })).error?.message).toContain('1 record(s) that Salesforce gave no answer for may still be in the org.')
  expect(changes().slice(2)).toEqual([['DELETE', 'new1']])
})

it('starts at a later step with the IDs that an earlier load kept', async () => {
  await write('datasets/mapping.yml', mapping)
  runInFile(join(projectDir, 'data.db'), people.replace('BAD', 'Two'))
  const { load, changes } = await open()
  const options = { mapping: 'datasets/mapping.yml', database_url: 'sqlite:///data.db' }
  expect((await load({ ...options, start_step: 'Contacts' })).error?.message).toContain('reset_oids')
  expect((await load({ ...options, reset_oids: false })).error).toBeUndefined()
  expect((await load({ ...options, reset_oids: false, start_step: 'Contacts' })).error).toBeUndefined()
  expect(changes().at(-1)).toEqual(['POST', { LastName: 'Lee', AccountId: 'new1' }, { LastName: 'Roe', AccountId: 'new2' }])
  // A load that resets the IDs forgets them for the next one.
  expect((await load(options)).success).toBe(true)
  expect((await load({ ...options, reset_oids: false, start_step: 'Contacts' })).error).toMatchObject({ code: 'INVALID_MAPPING' })
  expect((await load({ ...options, start_step: 'Nope' })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('loads the dataset named after the org before the default one, and nothing in a project without either', async () => {
  const { load, changes } = await open()
  expect(await load({}, 'dev')).toMatchObject({ success: true, data: { writes: [] } })
  const one = 'Accounts: { sf_object: Account, fields: [Name] }'
  await write('datasets/mapping.yml', one)
  await write('datasets/sample.sql', table('Account', ['Name'], ['A1', 'Default']))
  await write('datasets/dev/dev.mapping.yml', one)
  await write('datasets/dev/dev.dataset.sql', table('Account', ['Name'], ['A1', 'Dev']))
  await load({}, 'dev')
  await load({}, 'qa')
  await load({ org_shape_match_only: true, sql_path: 'datasets/sample.sql' }, 'dev')
  await load({ org_shape_match_only: true }, 'qa')
  expect(changes()).toEqual([['POST', { Name: 'Dev' }], ['POST', { Name: 'Default' }], ['POST', { Name: 'Dev' }]])
})

it('shows the loaded records as recently viewed, except those of an object without a tab', async () => {
  await write('datasets/mapping.yml', `
Accounts: { sf_object: Account, fields: [Name] }
Seats: { sf_object: Seat__c, fields: [Row__c], lookups: { Account__c: { table: Account } } }
`)
  await write('datasets/sample.sql', [table('Account', ['Name'], ['A1', 'One']), table('Seat__c', ['Row__c', 'Account__c'], ['S1', '4', 'A1'])].join('\n'))
  const { load, received } = await open({ tabs: ['Other__c'] })
  const viewed = () => received.flatMap(({ soql }) => soql?.includes('FOR VIEW') ? [soql] : [])
  await load({ set_recently_viewed: false })
  expect(viewed()).toEqual([])
  expect((await load()).success).toBe(true)
  expect(viewed()).toEqual(['SELECT Id FROM Account ORDER BY CreatedDate DESC LIMIT 1000 FOR VIEW'])
})

it('takes names as they are written when inject_namespaces is off', async () => {
  await write('datasets/mapping.yml', 'Seats: { sf_object: ns__Seat__c, fields: [Row__c, Account__c] }')
  await write('datasets/sample.sql', table('ns__Seat__c', ['Row__c', 'Account__c'], ['S1', '4', '001']))
  const { load } = await open()
  expect((await load({ namespace_inject: 'ns' })).success).toBe(true)
  expect((await load({ namespace_inject: 'ns', inject_namespaces: false })).error?.message).toContain('no object ns__Seat__c')
})
