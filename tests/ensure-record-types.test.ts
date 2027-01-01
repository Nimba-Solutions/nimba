import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readManifest, readXml } from '../src/metadata/xml.js'
import { runInOrg, writeFiles } from './metadata.js'
import { records } from './server.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'nimba.yml': 'tasks: {}' })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const values = [{ value: 'Old', active: false }, { value: 'A/B & C', active: true }, { value: 'D', active: true }]
const describe = (name: string) => ({ name, fields: [{ name: name === 'Opportunity' ? 'StageName' : 'Status', picklistValues: values }], recordTypeInfos: [] })
const ensure = (sobject: string, existing: string[] = [], options: object = {}) => runInOrg(directory, {
  reply: ({ soql }) => soql ? records(...existing.map(DeveloperName => ({ DeveloperName }))) : describe(sobject),
}, (project, org) => project.runTask('ensure_record_types', { sobject, ...options }, { org }))

it('creates the record type with the business process its object needs', async () => {
  const { result, deployed: [files] } = await ensure('Opportunity', [], { record_type_description: 'Why' })
  expect(result.data).toEqual({ created: true })
  expect(readManifest(files!['package.xml']!)).toEqual({ BusinessProcess: ['Opportunity.Default'], RecordType: ['Opportunity.Default'] })
  expect(readXml(files!['objects/Opportunity.object']!, 'CustomObject')).toMatchObject({
    businessProcesses: { fullName: 'Default', isActive: 'true', values: { fullName: 'A%2FB %26 C', default: 'false' } },
    recordTypes: { fullName: 'Default', active: 'true', businessProcess: 'Default', description: 'Why', label: 'Default' },
  })
  const lead = (await ensure('Lead')).deployed[0]!['objects/Lead.object']!
  expect(readXml(lead, 'CustomObject')).toMatchObject({ businessProcesses: { values: { default: 'true' } } })
  const account = (await ensure('Account')).deployed[0]!
  expect(readManifest(account['package.xml']!)).toEqual({ RecordType: ['Account.Default'] })
  expect(account['objects/Account.object']).not.toContain('usinessProcess')
})

it('leaves an object with record types alone, unless it is told to add another', async () => {
  expect(await ensure('Account', ['Business'])).toMatchObject({ result: { data: { created: false } }, deployed: [] })
  expect(await ensure('Account', ['Business'], { force_create: true })).toMatchObject({ result: { data: { created: true } } })
  expect(await ensure('Account', ['Default'], { force_create: true })).toMatchObject({ result: { data: { created: false } }, deployed: [] })
  expect((await ensure('Thing__c')).result.success).toBe(false)
})
