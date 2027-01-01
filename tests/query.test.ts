import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Query } from '../src/tasks/query.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const attributes = { type: 'Contact' }
it.each([
  ['SELECT name, Account.Name FROM Contact', [{ attributes, Name: 'Lee, "Al"', Account: { attributes, Name: 'One' } }, { attributes, Name: null, Account: null }],
    '"name","Account.Name"\n"Lee, ""Al""","One"\n"",""'],
  ['SELECT Name FROM Contact', [], '"Name"'],
  ['SELECT COUNT(Id) total, (SELECT Id FROM Cases) FROM Contact', [{ attributes, total: 2, Cases: { records: [{ Id: '500' }] } }], '"total","Cases"\n"2","[{""Id"":""500""}]"'],
])('writes the records of %s as CSV', async (query, found, csv) => {
  const server = await localOrg(() => records(...found))
  close = server.close
  expect((await new Query({ projectDir, org: server.org } as never, { query, result_file: 'out.csv' }).run()).error).toBeUndefined()
  expect((await readFile(join(projectDir, 'out.csv'), 'utf8')).trim().replaceAll('\r', '')).toBe(csv)
})
