import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readManifest } from '../src/metadata/xml.js'
import { runInOrg, writeFiles } from './metadata.js'
import { records } from './server.js'
import { isDeploy } from './soap.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'nimba.yml': 'project: { package: { namespace: app } }' })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const xml = (type: string, content: string) => `<${type} xmlns="http://soap.sforce.com/2006/04/metadata">${content}</${type}>`
const field = (name: string) => `<fields><fullName>${name}</fullName><type>Checkbox</type></fields>`
const manifest = xml('Package', '<types><members>*</members><name>CustomObject</name></types><version>64.0</version>')
const version = { MajorVersion: 1, MinorVersion: 0, PatchVersion: 0, BuildNumber: 1, IsBeta: false }

async function run(task: string, installed: string[]) {
  const { result, received, deployed } = await runInOrg(directory, {
    reply: () => records(...installed.map(NamespacePrefix => ({ SubscriberPackage: { Id: '033', NamespacePrefix }, SubscriberPackageVersionId: '04t', SubscriberPackageVersion: version }))),
  }, (project, org) => project.runTask(task, {}, { org }))
  expect(result.error).toBeUndefined()
  // Salesforce only warns about deleting what the org does not have, and fails on a warning unless told to ignore it.
  for (const { body } of received.filter(isDeploy)) expect(body).toContain('<ignoreWarnings>true</ignoreWarnings>')
  return { data: result.data, deleted: deployed.map(files => readManifest(files['destructiveChanges.xml']!)) }
}

it('deletes only what each bundle adds to the org, starting with the last bundle', async () => {
  await writeFiles(join(directory, 'unpackaged/post'), {
    'first/package.xml': manifest,
    'first/objects/Local__c.object': xml('CustomObject', `<label>Local</label>${field('One__c')}<recordTypes><fullName>R</fullName></recordTypes>`),
    'first/objects/___NAMESPACE___Thing__c.object': xml('CustomObject', `${field('Extra__c')}${field('%%%NAMESPACE%%%Packaged__c')}<label>Thing</label>`),
    'first/objects/Local2__c.object': xml('CustomObject', field('Two__c')),
    'first/objects/Account.object': xml('CustomObject', `${field('Name')}${field('Three__c')}`),
    'second/package.xml': manifest,
    'second/labels/CustomLabels.labels': xml('CustomLabels', '<labels><fullName>Mine</fullName><value>x</value></labels>'),
    'second/profiles/Admin.profile': xml('Profile', '<custom>false</custom>'),
    'second/profiles/Mine.profile': xml('Profile', '<custom>true</custom>'),
    'second/layouts/___NAMESPACE___Thing__c-Mine.layout': xml('Layout', ''),
    'second/layouts/___NAMESPACE___Thing__c-___NAMESPACE___Thing Layout.layout': xml('Layout', ''),
  })
  const expected = (prefix: string) => [
    { CustomLabel: ['Mine'], Layout: [`${prefix}Thing__c-Mine`], Profile: ['Mine'] },
    { CustomField: ['Account.Three__c', 'Local2__c.Two__c', 'Local__c.One__c', `${prefix}Thing__c.Extra__c`].sort(), CustomObject: ['Local__c'] },
  ]
  expect((await run('uninstall_post', [])).deleted).toEqual(expected(''))
  expect((await run('uninstall_post', ['app'])).deleted).toEqual(expected('app__'))
})

it('deletes a package of the org, apart from what Salesforce provides for sites', async () => {
  await writeFiles(directory, { 'nimba.yml': 'project: { package: { name: App } }' })
  const page = xml('ApexPage', '<apiVersion>64.0</apiVersion><label>x</label>')
  const retrieved = {
    'package.xml': manifest, 'pages/SiteLogin.page': '', 'pages/SiteLogin.page-meta.xml': page, 'pages/Mine.page': '', 'pages/Mine.page-meta.xml': page,
    'objects/Account.object': xml('CustomObject', field('Three__c')),
  }
  const uninstall = async (options: object) => {
    const { result, deployed } = await runInOrg(directory, { retrieved }, (project, org) => project.runTask('uninstall_packaged', { ...options }, { org }))
    return { data: result.data, deleted: deployed.map(files => readManifest(files['destructiveChanges.xml']!)) }
  }
  const components = { ApexPage: ['Mine'], CustomField: ['Account.Three__c'] }
  expect(await uninstall({ dry_run: true })).toEqual({ data: { components }, deleted: [] })
  expect(await uninstall({})).toEqual({ data: { components }, deleted: [components] })
})

it("deletes the project's own source, including what has the package's namespace in its name", async () => {
  await writeFiles(directory, {
    'sfdx-project.json': '{"packageDirectories":[{"path":"src","default":true}]}',
    'src/package.xml': manifest, 'src/objects/___NAMESPACE___Thing__c.object': xml('CustomObject', `<label>Thing</label>${field('%%%NAMESPACE%%%One__c')}`),
  })
  expect((await run('uninstall_src', [])).deleted).toEqual([{ CustomObject: ['Thing__c'], CustomField: ['Thing__c.One__c'] }])
})

it('does nothing in a project without bundles', async () => {
  expect(await run('uninstall_post', [])).toEqual({ data: { components: [] }, deleted: [] })
})

/** An org with the project's package. Deleting its metadata removes a first-generation package, and only a request removes a second-generation one. */
async function uninstall({ secondGeneration = false, status = 'Success' } = {}) {
  let looks = 0
  let requested = ''
  const { result, deployed } = await runInOrg(directory, {
    reply: ({ soql, body }) => {
      if (soql?.includes('UninstallRequestError')) return records({ Message: 'A flow uses it.' })
      if (soql?.includes('UninstallRequest')) return records({ Status: status })
      if (soql) return records(...looks++ && !secondGeneration ? [] : [installedApp])
      requested = body.SubscriberPackageVersionId
      return { id: '06y', success: true, errors: [] }
    },
  }, (project, org) => project.runTask('uninstall_managed', {}, { org }))
  return { data: result.data, error: result.error?.message, requested, deleted: deployed.map(files => readManifest(files['destructiveChanges.xml']!)) }
}
const installedApp = { SubscriberPackage: { Id: '033', NamespacePrefix: 'app' }, SubscriberPackageVersionId: '04t', SubscriberPackageVersion: version }

it("uninstalls the project's package, of either generation, when the org has it", async () => {
  const deleted = [{ InstalledPackage: ['app'] }]
  expect(await uninstall()).toEqual({ data: { uninstalled: true }, error: undefined, requested: '', deleted })
  expect(await uninstall({ secondGeneration: true })).toEqual({ data: { uninstalled: true }, error: undefined, requested: '04t', deleted })
  expect((await uninstall({ secondGeneration: true, status: 'Error' })).error).toBe('Salesforce did not uninstall app. A flow uses it.')
  expect(await run('uninstall_managed', ['other'])).toEqual({ data: { uninstalled: false }, deleted: [] })
})
