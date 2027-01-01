import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRawYaml } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GenerateDatasetMapping } from '../src/tasks/generate-dataset-mapping.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

type Field = { type?: string; nillable?: boolean; createable?: boolean; referenceTo?: string[] }
const to = (referenceTo: string, nillable = true): Field => ({ type: 'reference', nillable, referenceTo: [referenceTo] })
const objects: Record<string, Record<string, Field>> = {
  User: {}, Lead: { Name: {} }, Setting__c: {},
  Account: { Name: { nillable: false }, Phone: {}, Region__c: {}, ns__Tier__c: {}, OwnerId: to('User', false), ParentId: to('Account'), Fax__c: { createable: false } },
  ns__Trip__c: { Name: {}, ns__Account__c: to('Account'), ns__Stop__c: to('ns__Stop__c'), RecordTypeId: to('RecordType') },
  ns__Stop__c: { ns__Trip__c: to('ns__Trip__c', false), ns__Name__c: {}, Name__c: {}, RecordTypeId: to('RecordType') },
  other__Thing__c: { Name: {} },
}

async function generate(options: object, all = objects) {
  const server = await localOrg(({ path, soql }) => {
    if (soql) return records({ EntityDefinition: { QualifiedApiName: 'Account' } }, { EntityDefinition: null })
    const name = /sobjects\/(\w+)\/describe$/.exec(path)?.[1]
    if (!name) return { sobjects: Object.keys(all).map(name => ({ name, createable: true, customSetting: name === 'Setting__c' })) }
    return {
      recordTypeInfos: name === 'ns__Trip__c' ? [{}, {}] : [{}],
      fields: Object.entries(all[name]!).map(([name, field]) => ({ name, label: name, type: 'string', nillable: true, createable: true, ...field })),
    }
  })
  close = server.close
  const result = await new GenerateDatasetMapping({ projectDir, org: server.org } as never, { path: 'data/mapping.yml', ...options }).run()
  return { result, mapping: result.success ? loadRawYaml(join(projectDir, 'data/mapping.yml')) : undefined }
}

it('maps the objects and fields of the project, and the parents they need, in an order that loads', async () => {
  const { result, mapping } = await generate({ namespace_prefix: 'ns' })
  expect(result.data).toEqual({ objects: ['Account', 'ns__Trip__c', 'ns__Stop__c'] })
  expect(mapping).toEqual({
    'Insert Account': { sf_object: 'Account', fields: ['Name', 'Region__c', 'Tier__c'], lookups: { ParentId: { table: 'Account', after: 'Insert Account' } } },
    'Insert Trip__c': {
      sf_object: 'Trip__c', fields: ['Name', 'RecordTypeId'],
      lookups: { Account__c: { table: 'Account' }, Stop__c: { table: 'Stop__c', after: 'Insert Stop__c' } },
    },
    // Without its namespace, ns__Name__c would be another field of the object.
    'Insert Stop__c': { sf_object: 'Stop__c', fields: ['Name__c', 'ns__Name__c'], lookups: { Trip__c: { table: 'Trip__c' } } },
  })
})

it('adds and leaves out what the options name', async () => {
  const { mapping } = await generate({ namespace_prefix: 'ns__', include: 'Lead', ignore: 'ns__Stop__c, Account.ParentId', strip_namespace: false })
  expect(Object.keys(mapping as object)).toEqual(['Insert Account', 'Insert Lead', 'Insert ns__Trip__c'])
  expect(mapping).toMatchObject({ 'Insert Account': { fields: ['Name', 'Region__c', 'ns__Tier__c'] }, 'Insert ns__Trip__c': { lookups: { ns__Account__c: { table: 'Account' } } } })
  expect(await readFile(join(projectDir, 'data/mapping.yml'), 'utf8')).not.toContain('ParentId')
})

it('stops when objects need each other, and says how to go on', async () => {
  const cycle = { A__c: { B__c: to('B__c', false) }, B__c: { A__c: to('A__c', false) }, Account: {} }
  const { result } = await generate({}, cycle)
  expect(result.error).toMatchObject({ code: 'OBJECT_CYCLE', message: expect.stringContaining('A__c.B__c refers to B__c') })
  await close()
  expect((await generate({ break_cycles: 'auto' }, cycle)).result.data).toEqual({ objects: ['Account', 'A__c', 'B__c'] })
})
