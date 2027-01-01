import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CompositeApi } from '../src/tasks/composite-request.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const created = { compositeResponse: [{ referenceId: 'one', httpStatusCode: 201, body: { id: '001A', success: true } }] }

/** Send each body from a file of its own to an org that gives the next of `answers` to each. */
async function send(bodies: object[], answers: unknown[], options = {}) {
  const data_files = bodies.map((_, index) => `${index}.json`)
  for (const [index, body] of bodies.entries()) await writeFile(join(projectDir, `${index}.json`), JSON.stringify(body))
  const { org, received, close: stop } = await localOrg(({ soql }) => soql ? records({ Id: '005A' }) : answers.shift())
  close = stop
  const result = await new CompositeApi({ projectDir, org, logger: noopLogger } as never, { data_files, ...options }).run()
  return { result, sent: received.filter(({ path }) => path.endsWith('/composite')).map(({ body }) => body) }
}

it('fills in the namespace, the user and a new username', async () => {
  const body = { Id: '%%%USERID%%%', '%%%NAMESPACE%%%Size__c': 1, Username: 'a@example.com' }
  const { result, sent } = await send([{ compositeRequest: [{ body }] }], [created], { namespace_inject: 'ns', managed: true, namespaced: false, randomize_username: true })
  expect(result).toMatchObject({ success: true, data: { parts: [{ file: '0.json', referenceId: 'one', success: true, id: '001A' }] } })
  expect(sent[0].compositeRequest[0].body).toEqual({ Id: '005A', ns__Size__c: 1, Username: expect.stringMatching(/^a@example\.[a-z]{4}$/) })
})

it('stops at a request that Salesforce rolls back, and says why and what earlier requests wrote', async () => {
  const rolledBack = { compositeResponse: [
    { referenceId: 'two', httpStatusCode: 400, body: [{ message: 'The transaction was rolled back since another operation in the same transaction failed.' }] },
    { referenceId: 'three', httpStatusCode: 400, body: [{ message: 'Name is required.' }] },
  ] }
  const request = { allOrNone: true, compositeRequest: [] }
  const { result, sent } = await send([request, request, request], [created, rolledBack, created])
  expect(result).toMatchObject({ success: false, data: { parts: [{ id: '001A' }, { success: false }, { success: false }] } })
  expect(result.error).toMatchObject({ code: 'REQUEST_REFUSED', message: '1.json: Salesforce made none of the changes.\nthree: Name is required.' })
  expect(sent).toHaveLength(2)
})

it('never sends a request again when Salesforce does not answer', async () => {
  const { result, sent } = await send([{ compositeRequest: [] }, { compositeRequest: [] }], [created, undefined, created])
  expect(result).toMatchObject({ success: false, data: { parts: [{ id: '001A' }] }, error: { code: 'NO_ANSWER' } })
  expect(sent).toHaveLength(2)
})

it('sends nothing when any of the files is not a composite request', async () => {
  const { result, sent } = await send([{ compositeRequest: [] }, { records: [] }], [created])
  expect(result.error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('1.json') })
  expect(sent).toEqual([])
})
