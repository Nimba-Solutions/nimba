import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SfProject } from '@salesforce/core'
import { ComponentSet } from '@salesforce/source-deploy-retrieve'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { retrieveIntoFolder } from '../src/metadata/retrieve-folder.js'
import { readManifest, readXml } from '../src/metadata/xml.js'
import { metadataOrg, writeFiles } from './metadata.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'sfdx-project.json': '{"packageDirectories":[{"path":"force-app","default":true}]}', 'force-app/.gitkeep': '' })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const xml = (type: string, content: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">${content}</${type}>\n`
const field = (name: string, label = 'x') => `<fields><fullName>${name}</fullName><label>${label}</label><type>Checkbox</type></fields>`
const inOrg = {
  'package.xml': xml('Package', '<types><members>Account.app__New__c</members><name>CustomField</name></types><version>64.0</version>'),
  'objects/Account.object': xml('CustomObject', field('app__New__c')),
}
const read = (name: string) => readFile(join(directory, 'qa', name), 'utf8')

async function retrieve() {
  const { org, close } = await metadataOrg({ retrieved: inOrg })
  try {
    let written = 0
    const project = await SfProject.resolve(directory)
    const components = new ComponentSet([{ type: 'CustomField', fullName: 'Account.app__New__c' }])
    const missing = await retrieveIntoFolder({ org, project, components, folder: join(directory, 'qa'), namespace: 'app' }, async () => { written++ })
    expect([missing, written]).toEqual([[], 1])
  } finally {
    await close()
  }
}

it('merges a field into an object of a metadata-format folder, with tokens, and leaves the other files alone', async () => {
  const untouched = xml('CustomObject', `\n\n   ${field('%%%NAMESPACED_ORG%%%Odd__c')}`)
  await writeFiles(directory, {
    'qa/package.xml': xml('Package', '<fullName>QA</fullName><types><members>*</members><name>Report</name></types><types><members>Account</members><name>CustomObject</name></types><version>60.0</version>'),
    'qa/objects/Account.object': xml('CustomObject', field('%%%NAMESPACE%%%Old__c', 'Old')),
    'qa/objects/___NAMESPACE___Thing__c.object': untouched, 'qa/README.md': 'Notes',
  })
  await retrieve()
  const account = readXml(await read('objects/Account.object'), 'CustomObject')
  expect(account.fields).toMatchObject([{ fullName: '%%%NAMESPACE%%%New__c' }, { fullName: '%%%NAMESPACE%%%Old__c', label: 'Old' }])
  expect(await read('objects/___NAMESPACE___Thing__c.object')).toBe(untouched)
  expect((await readdir(join(directory, 'qa'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())).toHaveLength(4)
  const manifest = await read('package.xml')
  expect(readXml(manifest, 'Package')).toMatchObject({ fullName: 'QA', version: '60.0' })
  expect(readManifest(manifest)).toMatchObject({ Report: ['*'], CustomObject: ['%%%NAMESPACE%%%Thing__c', 'Account'], CustomField: expect.arrayContaining(['Account.%%%NAMESPACE%%%New__c', 'Account.%%%NAMESPACE%%%Old__c']) })
})

it('adds a custom label to the ones a folder has', async () => {
  const label = (name: string) => `<labels><fullName>${name}</fullName><value>x</value></labels>`
  await writeFiles(directory, { 'qa/package.xml': xml('Package', '<version>60.0</version>'), 'qa/labels/CustomLabels.labels': xml('CustomLabels', label('Old')) })
  const { org, close } = await metadataOrg({ retrieved: { 'package.xml': xml('Package', ''), 'labels/CustomLabels.labels': xml('CustomLabels', label('New')) } })
  try {
    const components = new ComponentSet([{ type: 'CustomLabel', fullName: 'New' }])
    await retrieveIntoFolder({ org, project: await SfProject.resolve(directory), components, folder: join(directory, 'qa') }, async () => {})
  } finally {
    await close()
  }
  expect(readXml(await read('labels/CustomLabels.labels'), 'CustomLabels').labels).toMatchObject([{ fullName: 'New' }, { fullName: 'Old' }])
})

it('makes a new folder in metadata format, and keeps a source-format folder as it is', async () => {
  await retrieve()
  expect(readManifest(await read('package.xml')).CustomField).toEqual(['Account.%%%NAMESPACE%%%New__c'])
  await rm(join(directory, 'qa'), { recursive: true })
  const source = {
    'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Mine</label>'),
    'objects/Account/fields/Old__c.field-meta.xml': xml('CustomField', '<fullName>Old__c</fullName>'),
  }
  await writeFiles(join(directory, 'qa'), source)
  await retrieve()
  const files = await readdir(join(directory, 'qa'), { recursive: true })
  // The deploy library puts a new component in main/default, as `sf project retrieve` does.
  expect(files.map(name => name.replaceAll('\\', '/'))).toContain('main/default/objects/Account/fields/___NAMESPACE___New__c.field-meta.xml')
  expect(files).not.toContain('package.xml')
  for (const [name, content] of Object.entries(source)) expect(await read(name)).toBe(content)
})
