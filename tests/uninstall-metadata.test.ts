import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { withPackage } from '../src/metadata/source.js'
import { deleteComponents, localMembers } from '../src/tasks/uninstall-metadata.js'
import { localOrg, records } from './server.js'
import { deployAnswer, isDeploy } from './soap.js'

let project: string
beforeEach(async () => { project = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(() => rm(project, { recursive: true, force: true }))

const field = (name: string) => `<fullName>${name}</fullName><label>x</label><type>Checkbox</type>`
const names = async () => Object.fromEntries([...await withPackage(join(project, 'src'), project, localMembers)].map(([type, found]) => [type, [...found].sort()]))

it('counts the parts of an object as present, so that uninstalling never deletes a field the project has', async () => {
  await mkdir(join(project, 'src/objects'), { recursive: true })
  await writeFile(join(project, 'src/package.xml'), '<Package><types><members>*</members><name>ApexClass</name></types></Package>')
  await writeFile(join(project, 'src/objects/___NAMESPACE___A__c.object'),
    `<CustomObject><fields>${field('%%%NAMESPACE%%%One__c')}</fields><fields>${field('Two__c')}</fields><listViews><fullName>All</fullName></listViews></CustomObject>`)
  expect(await names()).toEqual({ ApexClass: ['*'], CustomObject: ['A__c'], CustomField: ['A__c.One__c', 'A__c.Two__c'], ListView: ['A__c.All'] })
})

it.each([
  ['Enterprise Edition', 'production', false],
  ['Developer Edition', 'production', true],
  ['Enterprise Edition', 'sandbox', true],
] as const)('deletes for good only where Salesforce allows it: %s, %s', async (type, kind, expected) => {
  const { org, received, close } = await localOrg(request => request.soql ? records({ OrganizationType: type }) : deployAnswer(request), { kind })
  Object.assign(org.connection, { retrieveMaxApiVersion: async () => '64.0', getApiVersion: () => '64.0', getAuthInfoFields: () => ({}), getUsername: () => 'admin@example.com' })
  await deleteComponents(org, { ApexClass: ['Old'] }, noopLogger, true)
  await close()
  expect(/<purgeOnDelete>(\w+)</.exec(received.find(isDeploy)!.body)?.[1]).toBe(String(expected))
})

it('counts them the same in source format', async () => {
  await mkdir(join(project, 'src/objects/A__c/fields'), { recursive: true })
  await writeFile(join(project, 'src/objects/A__c/A__c.object-meta.xml'), '<CustomObject><label>A</label></CustomObject>')
  await writeFile(join(project, 'src/objects/A__c/fields/One__c.field-meta.xml'), `<CustomField>${field('One__c')}</CustomField>`)
  expect(await names()).toEqual({ CustomObject: ['A__c'], CustomField: ['A__c.One__c'] })
})
