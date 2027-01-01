import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UpdateData } from '../src/tasks/update-data.js'
import { fakeTool, removeFakeTools } from './fake-tool.js'
import { localOrg, records } from './server.js'

vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn: (await import('./fake-tool.js')).spawn }))

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(projectDir, 'recipe.yml'), '')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  removeFakeTools()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const accounts = [{ Id: '001A', Name: 'Say "hi"', ns__Tier__c: null }, { Id: '001B', Name: 'B', ns__Tier__c: 2 }]
async function update(options = {}, found: object[] = accounts) {
  const server = await localOrg(({ method, path, soql, body }) => {
    if (soql) return records(...found)
    if (path.endsWith('/describe')) return { fields: ['Id', 'Name', 'ns__Tier__c', 'Phone'].map(name => ({ name, type: 'string' })) }
    if (method === 'GET') return { sobjects: [{ name: 'Account' }] }
    return body.records.map(({ id, Phone }: { id: string; Phone: string }) => Phone === 'BAD'
      ? { success: false, errors: [{ statusCode: 'NO', message: 'Bad.' }] } : { success: true, id, errors: [] })
  })
  close = server.close
  const task = new UpdateData({ projectDir, org: server.org } as never, { object: 'Account', recipe: 'recipe.yml', namespace_inject: 'ns', ...options } as never)
  return { result: await task.run(), received: server.received }
}

it('gives the recipe the chosen fields, and writes back what it makes of each record', async () => {
  await fakeTool(projectDir, 'snowfakery', `
    write(after('--output-file'), [['001A', 1], ['001B', 2]].map(([Oid, id]) =>
      ({ _table: 'Account', id, Phone: read(after('--update-input-file')) + args.slice(1, 7).join(' '), Tier__c: null, Oid })))`)
  const { result, received } = await update({ where: "Name != 'x'", fields: 'Name, Tier__c', recipe_options: 'color:red,size:2' })
  expect(result).toMatchObject({ success: true, data: { writes: [{ operation: 'update', written: ['001A', '001B'] }] } })
  expect(received.find(({ soql }) => soql)?.soql).toBe("SELECT Id, Name, ns__Tier__c FROM Account WHERE Name != 'x'")
  const Phone = '"Oid","Name","Tier__c"\n"001A","Say ""hi""",""\n"001B","B","2"\n--option color red --option size 2'
  expect(received.at(-1)?.body.records).toMatchObject([{ id: '001A', Phone, ns__Tier__c: null }, { id: '001B', Phone, ns__Tier__c: null }])
})

it('fails for a refused record unless ignore_row_errors is set, and reports it either way', async () => {
  await fakeTool(projectDir, 'snowfakery', `write(after('--output-file'), [{ Oid: '001A', Phone: 'BAD' }, { Oid: '001B', Phone: '1' }])`)
  const writes = [{ written: ['001B'], refused: 1 }]
  expect((await update()).result).toMatchObject({ success: false, error: { code: 'PARTIAL_WRITE' }, data: { writes } })
  await close()
  const { result } = await update({ ignore_row_errors: true })
  expect(result).toMatchObject({ success: true, data: { writes } })
  expect(JSON.stringify(result.data)).toContain('001A')
})

it.each([
  ['a recipe that leaves out a record', `write(after('--output-file'), [{ Oid: '001A', Phone: '1' }])`, 'INVALID_RECIPE'],
  ['a recipe that sets a field the org lacks', `write(after('--output-file'), [{ Oid: '001A', Nope: 1 }, { Oid: '001B', Nope: 1 }])`, 'FIELD_NOT_FOUND'],
  ['a recipe that fails', `console.error('bad line 3'); process.exit(1)`, 'SNOWFAKERY_FAILED'],
])('updates nothing after %s', async (_case, script, code) => {
  await fakeTool(projectDir, 'snowfakery', script)
  const { result, received } = await update()
  expect(result.error).toMatchObject({ code })
  if (code === 'SNOWFAKERY_FAILED') expect(result.error?.message).toContain('bad line 3')
  expect(received.filter(({ method }) => method !== 'GET')).toEqual([])
})

it('names the tool that is not installed, and does not need it when there is nothing to update', async () => {
  vi.stubEnv('PATH', projectDir)
  expect((await update()).result.error).toMatchObject({ code: 'TOOL_NOT_INSTALLED', message: expect.stringContaining('snowfakery') })
  await close()
  expect((await update({}, [])).result).toMatchObject({ success: true, data: { writes: [] } })
})
