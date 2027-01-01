import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readManifest, readXml } from '../src/metadata/xml.js'
import { runInOrg, writeFiles } from './metadata.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(() => rm(directory, { recursive: true, force: true }))

const apexMeta = '<?xml version="1.0" encoding="UTF-8"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>64.0</apiVersion></ApexClass>'
const object = (content: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n${content}\n</CustomObject>\n`
const field = (name: string) => `<fields><fullName>${name}</fullName><label>It&apos;s</label><type>Checkbox</type></fields>`
const project = {
  'nimba.yml': 'project: { package: { name: App, name_managed: App Managed, namespace: app, install_class: Install } }',
  'sfdx-project.json': '{"packageDirectories":[{"path":"src","default":true}]}',
  'src/package.xml': '<Package><types><members>A</members><name>ApexClass</name></types><version>63.0</version></Package>',
  'src/classes/A.cls': '//cumulusci-managed@Deprecated\nclass A {}',
  'src/classes/A.cls-meta.xml': apexMeta,
  'src/objects/Thing__c.object': object(`${field('One__c')}\n<visibility>Protected</visibility>\n<listViews><fullName>All</fullName><filterScope>Everything</filterScope></listViews>`),
  'src/objects/Account.object': object(field('Two__c')),
}
const inPackage = '<Package><types><members>Thing__c.One__c</members><members>Thing__c.Gone__c</members><name>CustomField</name></types><version>64.0</version></Package>'
const run = (flow: string) => runInOrg(directory, {
  kind: 'production', retrieved: { 'package.xml': inPackage }, reply: ({ soql }) => soql ? { totalSize: 0, done: true, records: [] } : { compiled: true, success: true },
}, (project, org) => project.runFlow(flow, {}, { org, confirm: async () => true }))
const listed = { ApexClass: ['A'], CustomField: ['Account.Two__c', 'Thing__c.One__c'], CustomObject: ['Thing__c'], ListView: ['Thing__c.All'] }

it('deploys to the packaging org into the managed package, uncomments its annotations, and deletes what the project no longer has', async () => {
  await writeFiles(directory, project)
  const { result, deployed: [source, deletion] } = await run('deploy_packaging')
  expect(result.error).toBeUndefined()
  expect(source!['classes/A.cls']).toBe('@Deprecated\nclass A {}')
  expect(readXml(source!['package.xml']!, 'Package')).toMatchObject({ fullName: 'App Managed', postInstallClass: 'Install', version: '63.0' })
  expect(readManifest(source!['package.xml']!)).toEqual(listed)
  expect(readManifest(deletion!['destructiveChanges.xml']!)).toEqual({ CustomField: ['Thing__c.Gone__c'] })
  expect(await readFile(join(directory, 'src/classes/A.cls'), 'utf8')).toBe(project['src/classes/A.cls'])
})

it('deploys to Enterprise Edition without the settings it refuses, and changes nothing else', async () => {
  await writeFiles(directory, project)
  const { result, deployed: [source, deletion] } = await run('deploy_unmanaged_ee')
  expect(result.error).toBeUndefined()
  expect(source!['classes/A.cls']).toContain('//cumulusci-managed')
  expect(source!['objects/Thing__c.object']).toBe(project['src/objects/Thing__c.object'].replace('<visibility>Protected</visibility>\n', ''))
  expect(readXml(source!['package.xml']!, 'Package')).toMatchObject({ fullName: 'App' })
  expect(readXml(source!['package.xml']!, 'Package')).not.toHaveProperty('postInstallClass')
  expect(deletion).toHaveProperty(['destructiveChanges.xml'])
})

it('creates an empty package that has the name of the project', async () => {
  await writeFiles(directory, project)
  const { result, deployed } = await runInOrg(directory, {}, (project, org) => project.runTask('create_package', {}, { org }))
  expect(result.error).toBeUndefined()
  expect(deployed).toHaveLength(1)
  expect(Object.keys(deployed[0]!)).toEqual(['package.xml'])
  expect(readXml(deployed[0]!['package.xml']!, 'Package')).toMatchObject({ fullName: 'App', version: '67.0' })
})

it('removes only what a package.xml does not list, one part of a file at a time', async () => {
  const label = (name: string) => `<labels><fullName>${name}</fullName><value>x</value></labels>`
  const report = '<Report xmlns="http://soap.sforce.com/2006/04/metadata"/>'
  const thing = (fields: string) => object(`${fields}<!-- kept -->`)
  await writeFiles(directory, {
    'nimba.yml': '{}',
    'src/package.xml': `<Package>${Object.entries({
      ApexClass: ['A'], CustomField: ['%%%NAMESPACE%%%Thing__c.One__c'], CustomLabel: ['*'], Report: ['Sales/Kept'],
    }).map(([type, names]) => `<types>${names.map(name => `<members>${name}</members>`).join('')}<name>${type}</name></types>`).join('')}</Package>`,
    'src/classes/A.cls': 'class A {}', 'src/classes/A.cls-meta.xml': apexMeta, 'src/classes/B.cls': 'class B {}', 'src/classes/B.cls-meta.xml': apexMeta,
    'src/labels/CustomLabels.labels': `<CustomLabels xmlns="http://soap.sforce.com/2006/04/metadata">${label('Mine')}</CustomLabels>`,
    'src/objects/___NAMESPACE___Thing__c.object': thing(field('One__c') + field('Two__c')),
    'src/objects/Gone__c.object': object(field('One__c')), 'src/objects/Account.object': object(field('Two__c')),
    'src/reports/Sales/Kept.report': report, 'src/reports/Sales/Gone.report': report,
    'src/reports/Sales-meta.xml': '<ReportFolder xmlns="http://soap.sforce.com/2006/04/metadata"><name>Sales</name></ReportFolder>',
  })
  const { result } = await runInOrg(directory, {}, project => project.runTask('strip_unwanted_components'))
  expect(result.error).toBeUndefined()
  expect([...result.data!.removed as string[]].sort()).toEqual([
    'ApexClass B', 'CustomField ___NAMESPACE___Thing__c.Two__c', 'CustomField Account.Two__c', 'CustomField Gone__c.One__c', 'CustomObject Gone__c', 'Report Sales', 'Report Sales/Gone',
  ].sort())
  expect(await readFile(join(directory, 'src/objects/___NAMESPACE___Thing__c.object'), 'utf8')).toBe(thing(field('One__c')))
  expect((await readdir(join(directory, 'src'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(({ name }) => name).sort())
    .toEqual(['A.cls', 'A.cls-meta.xml', 'Account.object', 'CustomLabels.labels', 'Kept.report', '___NAMESPACE___Thing__c.object', 'package.xml'].sort())
})

it('writes a manifest under another name and with other classes, and one that lists only what can be deleted', async () => {
  await writeFiles(directory, { ...project, 'src/objects/___NAMESPACE___Extra__c.object': object(`<label>Extra</label>${field('%%%NAMESPACE%%%F__c')}`) })
  const update = async (options: object) => {
    const { result } = await runInOrg(directory, {}, project => project.runTask('update_package_xml', { output: 'other.xml', ...options }))
    expect(result.error).toBeUndefined()
    return readFile(join(directory, 'other.xml'), 'utf8')
  }
  expect(readXml(await update({ managed: true, package_name: 'Mine', uninstall_class: 'Leave' }), 'Package'))
    .toMatchObject({ fullName: 'Mine', postInstallClass: 'Install', uninstallClass: 'Leave' })
  expect(readXml(await update({ install_class: 'Unused' }), 'Package')).not.toHaveProperty('postInstallClass')
  // Thing__c.object has no label, so it only changes an object. Account belongs to Salesforce.
  expect(readManifest(await update({ delete: true }))).toEqual({
    ApexClass: ['A'], CustomObject: ['%%%NAMESPACE%%%Extra__c'], ListView: ['Thing__c.All'],
    CustomField: ['%%%NAMESPACE%%%Extra__c.%%%NAMESPACE%%%F__c', 'Account.Two__c', 'Thing__c.One__c'],
  })
  expect(await readFile(join(directory, 'src/package.xml'), 'utf8')).toBe(project['src/package.xml'])
})

it('writes package.xml from the files, with namespace tokens it can fill in later', async () => {
  await writeFiles(directory, { ...project, 'src/objects/___NAMESPACE___Extra__c.object': object(field('%%%NAMESPACE%%%F__c')), 'src/objects/other__Thing__c.object': object(field('G__c')) })
  const { result } = await runInOrg(directory, {}, project => project.runTask('update_package_xml'))
  expect(result.error).toBeUndefined()
  const text = await readFile(join(directory, 'src/package.xml'), 'utf8')
  expect(readXml(text, 'Package')).toMatchObject({ fullName: 'App', version: '67.0' })
  expect(readManifest(text)).toEqual({
    ...listed, CustomObject: ['%%%NAMESPACE%%%Extra__c', 'Thing__c'],
    CustomField: ['%%%NAMESPACE%%%Extra__c.%%%NAMESPACE%%%F__c', 'Account.Two__c', 'Thing__c.One__c', 'other__Thing__c.G__c'],
  })
})
