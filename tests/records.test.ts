import { afterEach, expect, it } from 'vitest'
import { writeRecords } from '../src/salesforce/records.js'
import { DeleteData } from '../src/tasks/delete-data.js'
import { InsertRecord } from '../src/tasks/insert-record.js'
import { localOrg, records, type Received } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())
const open = async (reply: (request: Received) => unknown) => {
  const server = await localOrg(reply)
  close = server.close
  return server
}
const accounts = (count: number) => Array.from({ length: count }, (_, index) => ({ Name: `Account ${index}` }))
const written = (rows: { Name: string }[]) => rows.map(({ Name }) => Name.endsWith('3')
  ? { success: false, id: null, errors: [{ statusCode: 'BAD', message: 'No.' }] } : { success: true, id: `id of ${Name}`, errors: [] })

it('says what became of each record, in order, over several REST requests', async () => {
  const { org, received } = await open(({ body }) => written(body.records))
  const outcomes = await writeRecords(org, { object: 'Account', operation: 'insert', records: accounts(5), batchSize: 2 })
  expect(received).toHaveLength(3)
  expect(outcomes.map(outcome => outcome.state)).toEqual(['written', 'written', 'written', 'refused', 'written'])
  expect(outcomes[4]).toEqual({ state: 'written', id: 'id of Account 4' })
})

it('stops at a request with no answer, and does not claim the rest', async () => {
  let requests = 0
  const { org, received } = await open(({ body }) => ++requests === 2 ? undefined : written(body.records))
  const outcomes = await writeRecords(org, { object: 'Account', operation: 'insert', records: accounts(6), batchSize: 2 })
  expect(outcomes.map(outcome => outcome.state)).toEqual(['written', 'written', 'unknown', 'unknown', 'unsent', 'unsent'])
  expect(received).toHaveLength(2)
})

/** The Bulk API, which runs each batch in the state `states` gives it. */
const bulk = (states: string[]) => {
  const batches: { Name: string }[][] = []
  return ({ method, path, body }: Received) => {
    if (method === 'POST' && path.endsWith('/batch')) return { id: String(batches.push(body) - 1), state: 'Queued' }
    if (method === 'POST') return { id: '750' }
    if (path.endsWith('/batch')) return { batchInfo: batches.map((_, index) => ({ id: String(index), state: states[index], stateMessage: 'Broken' })) }
    return written(batches[Number(/batch\/(\d+)/.exec(path)![1])]!)
  }
}

it('sends 2,000 records through the Bulk API, and fewer through REST', async () => {
  const { org, received } = await open(bulk(['Completed']))
  const outcomes = await writeRecords(org, { object: 'Account', operation: 'insert', records: accounts(2_000) })
  expect(received[0]).toMatchObject({ path: '/services/async/64.0/job', body: { object: 'Account', operation: 'insert', contentType: 'JSON' } })
  expect(outcomes[1_999]).toEqual({ state: 'written', id: 'id of Account 1999' })
  expect(outcomes[3]).toEqual({ state: 'refused', error: 'BAD: No.' })
})

it('names the external ID of a bulk upsert', async () => {
  const { org, received } = await open(bulk(['Completed']))
  await writeRecords(org, { object: 'Account', operation: 'upsert', externalId: 'Name', records: accounts(1), api: 'bulk' })
  expect(received[0]?.body).toMatchObject({ operation: 'upsert', externalIdFieldName: 'Name' })
})

it('tells the batches of a bulk job apart', async () => {
  const { org } = await open(bulk(['Completed', 'Failed', 'Not Processed']))
  const outcomes = await writeRecords(org, { object: 'Account', operation: 'insert', records: accounts(3), batchSize: 1, api: 'bulk' })
  expect(outcomes.map(outcome => outcome.state)).toEqual(['written', 'unknown', 'unsent'])
})

it('claims nothing when the bulk job never starts', async () => {
  const { org, received } = await open(() => undefined)
  const outcomes = await writeRecords(org, { object: 'Account', operation: 'insert', records: accounts(2), api: 'bulk' })
  expect(outcomes.map(outcome => outcome.state)).toEqual(['unsent', 'unsent'])
  expect(received).toHaveLength(1)
})

it('inserts a record from text or YAML', async () => {
  const { org, received } = await open(() => ({ id: '001', success: true, errors: [] }))
  for (const values of ['Name:Acme, Website:https://acme.example', { Name: 'Acme', Website: 'https://acme.example' }]) {
    expect(await new InsertRecord({ projectDir: '.', org } as never, { object: 'Account', values }).run()).toMatchObject({ success: true, data: { id: '001' } })
    expect(received.at(-1)).toMatchObject({ path: expect.stringMatching(/sobjects\/Account$/), body: { Name: 'Acme', Website: 'https://acme.example' } })
  }
})

async function remove(options: object, refusedId?: string) {
  const { org, received } = await open(({ method, path, soql }) => {
    if (soql) return records({ Id: '001A' }, { Id: '001B' })
    if (method === 'GET' && path.endsWith('/sobjects')) return { sobjects: [{ name: 'Account' }, { name: 'ns__Thing__c' }] }
    if (method === 'DELETE') return ['001A', '001B'].map(id => ({ id, success: id !== refusedId, errors: id === refusedId ? [{ statusCode: 'LOCKED', message: 'In use.' }] : [] }))
  })
  const result = await new DeleteData({ projectDir: '.', org } as never, options as never).run()
  return { result, queries: received.flatMap(request => request.soql ?? []), deletes: received.filter(request => request.method === 'DELETE').length }
}

it('deletes what the condition matches, and finds the object in its namespace', async () => {
  const { result, queries } = await remove({ objects: 'Thing__c', where: "Name = 'x'", namespace_inject: 'ns' })
  expect(result).toMatchObject({ success: true, data: { writes: [{ object: 'ns__Thing__c', written: ['001A', '001B'] }] } })
  expect(queries).toEqual(["SELECT Id FROM ns__Thing__c WHERE Name = 'x'"])
})

it('fails when one record stays, names the ones that are gone, and goes no further', async () => {
  const { result, queries } = await remove({ objects: 'Account, ns__Thing__c' }, '001B')
  expect(result).toMatchObject({ success: false, data: { writes: [{ object: 'Account', written: ['001A'], refused: 1 }] } })
  expect(result.error).toMatchObject({ code: 'PARTIAL_WRITE', message: 'delete of Account: 1 written, 1 refused. LOCKED: In use.' })
  expect(queries).toHaveLength(1)
})

it('goes on past a record that Salesforce refuses to delete, if told to', async () => {
  const { result, queries } = await remove({ objects: 'Account, ns__Thing__c', ignore_row_errors: true }, '001B')
  expect(result).toMatchObject({ success: true, data: { writes: [{ written: ['001A'], refused: 1 }, { written: ['001A'], refused: 1 }] } })
  expect(queries).toHaveLength(2)
})

it('deletes nothing when an object does not exist', async () => {
  const { result, deletes } = await remove({ objects: 'Account, Nope__c' })
  expect(result.error).toMatchObject({ code: 'OBJECT_NOT_FOUND' })
  expect(deletes).toBe(0)
})
