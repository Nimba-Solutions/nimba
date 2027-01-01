import { GuardRegistry } from '@db-lyon/flowkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultPolicy, journalWrites, writePolicy, type WriteRecord } from '../src/salesforce/guards.js'
import { guardTransport, writes, type HttpResponse, type OrgRequest } from '../src/salesforce/requests.js'
import { localOrg, records } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())
const open = async (...args: Parameters<typeof localOrg>) => {
  const org = await localOrg(...args)
  close = org.close
  return org
}
const created = { id: '001000000000001', success: true, errors: [] }

describe('writes', () => {
  const rest = 'https://x.my.salesforce.com/services/data/v64.0'
  const soap = (operation: string) => ({ method: 'POST', url: 'https://x.my.salesforce.com/services/Soap/m/64.0', body: `<soapenv:Body><${operation} xmlns="m">` })
  it.each([
    ['a query', { method: 'GET', url: rest + '/query?q=x' }, false],
    ['anonymous Apex, which Salesforce runs through a GET', { method: 'GET', url: rest + '/tooling/executeAnonymous?anonymousBody=x' }, true],
    ['an insert', { method: 'POST', url: rest + '/sobjects/Account' }, true],
    ['a delete', { method: 'DELETE', url: rest + '/sobjects/Account/1' }, true],
    ['a deployment', soap('deploy'), true],
    ['a deployment status check', soap('checkDeployStatus'), false],
    ['an unknown SOAP call', soap('somethingNew'), true],
  ])('classifies %s', (_name, request, expected) => expect(writes(request)).toBe(expected))
})

describe('a request that gets no answer', () => {
  it('repeats a read after a lost connection, and never a write', async () => {
    let lost = 0
    const { org, received } = await open(({ method }) => method === 'GET' && lost++ ? records({ Id: '001' }) : undefined)
    expect(await org.query('SELECT Id FROM Account')).toMatchObject([{ Id: '001' }])
    await expect(org.connection.sobject('Account').create({ Name: 'A' })).rejects.toThrow()
    expect(received.map(request => request.method)).toEqual(['GET', 'GET', 'POST'])
  })

  it('repeats a read that Salesforce is too busy for, and never a write, even one sent as a GET', async () => {
    let busy = 0
    const { org, received } = await open(({ soql }) => soql && busy++ ? records() : Response.json([{ errorCode: 'SERVER_UNAVAILABLE', message: 'Busy' }], { status: 503 }))
    expect(await org.query('SELECT Id FROM Account')).toEqual([])
    await expect(org.connection.tooling.executeAnonymous('go();')).rejects.toThrow()
    await expect(org.connection.sobject('Account').delete('001000000000001')).rejects.toThrow()
    expect(received.map(request => request.path.split('/').at(-1))).toEqual(['query', 'query', 'executeAnonymous', '001000000000001'])
  })
})

it('sends a write again when it never left, as one write in the journal', async () => {
  const sending = vi.fn(async () => {})
  const httpRequest = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) }))
    .mockResolvedValue({ statusCode: 200, headers: {}, body: '' })
  const guards = new GuardRegistry<OrgRequest, HttpResponse>().registerAll([journalWrites({ sending, answered: async () => {} })])
  const transport = guardTransport({ httpRequest }, { orgId: '00D', username: 'a@example.com', kind: 'scratch' }, guards)
  expect(await transport.httpRequest({ method: 'POST', url: 'https://x.my.salesforce.com/services/data' })).toMatchObject({ statusCode: 200 })
  expect([httpRequest.mock.calls.length, sending.mock.calls.length]).toEqual([2, 1])
})

describe('write policy', () => {
  it('never sends a write the user declines, and still reads', async () => {
    const { org, received } = await open(() => records(), { kind: 'production', guards: [writePolicy(defaultPolicy, async () => false)] })
    await org.query('SELECT Id FROM Account')
    await expect(org.connection.sobject('Account').create({ Name: 'A' })).rejects.toMatchObject({ code: 'WRITE_DECLINED' })
    expect(received.map(request => request.method)).toEqual(['GET'])
  })

  it('asks once for each org, and never for a scratch org', async () => {
    const confirm = vi.fn(async () => true)
    const production = await open(() => created, { kind: 'production', guards: [writePolicy(defaultPolicy, confirm)] })
    await production.org.connection.sobject('Account').create({ Name: 'A' })
    await production.org.connection.sobject('Account').create({ Name: 'B' })
    expect(confirm).toHaveBeenCalledOnce()
    await production.close()
    const scratch = await open(() => created, { guards: [writePolicy(defaultPolicy, confirm)] })
    await scratch.org.connection.sobject('Account').create({ Name: 'C' })
    expect(confirm).toHaveBeenCalledOnce()
  })
})

describe('write journal', () => {
  const journal = () => {
    const sent: WriteRecord[] = []
    const answered: [string, number][] = []
    return { sent, answered, guard: journalWrites({
      sending: async write => { sent.push(write) }, answered: async (id, status) => { answered.push([id, status]) } }) }
  }

  it('records a write before Salesforce receives it, and then its answer', async () => {
    const { sent, answered, guard } = journal()
    let recordedFirst = false
    const { org } = await open(() => { recordedFirst = sent.length === 1; return created }, { guards: [guard] })
    await org.connection.sobject('Account').create({ Name: 'A' })
    expect(recordedFirst).toBe(true)
    expect(answered).toEqual([[sent[0]!.id, 200]])
  })

  it('leaves a write whose answer was lost with no recorded answer', async () => {
    const { sent, answered, guard } = journal()
    const { org, received } = await open(() => undefined, { guards: [guard] })
    await expect(org.connection.sobject('Account').create({ Name: 'A' })).rejects.toThrow()
    expect([sent.length, received.length]).toEqual([1, 1])
    expect(answered).toEqual([])
  })

  it.each<[string, unknown, boolean]>([
    ['/services/data/v64.0/sobjects/Account', Response.json([{ errorCode: 'REQUIRED_FIELD_MISSING' }], { status: 400 }), true],
    ['/services/data/v64.0/sobjects/Account', Response.json([], { status: 500 }), false],
    ['/services/data/v64.0/sobjects/Account', created, false],
    ['/services/apexrest/setup', Response.json([], { status: 400 }), false],
    ['/services/data/v64.0/tooling/executeAnonymous', { compiled: false, success: false }, true],
    // Salesforce undoes changes to records, but not a callout or an event that is published immediately.
    ['/services/data/v64.0/tooling/executeAnonymous', { compiled: true, success: false }, false],
  ])('says whether the answer of %s proves that nothing changed (%#)', async (url, answer, expected) => {
    const refused: boolean[] = []
    const guard = journalWrites({ sending: async () => {}, answered: async (_id, _status, did) => { refused.push(did) } })
    const { org } = await open(() => answer, { guards: [guard] })
    await org.connection.request({ method: 'POST', url, body: '{}' }).catch(() => undefined)
    expect(refused).toEqual([expected])
  })

  it('sends nothing when the write cannot be recorded', async () => {
    const guard = journalWrites({ sending: async () => { throw new Error('disk full') }, answered: async () => {} })
    const { org, received } = await open(() => created, { guards: [guard] })
    await expect(org.connection.sobject('Account').create({ Name: 'A' })).rejects.toThrow('disk full')
    expect(received).toEqual([])
  })
})
