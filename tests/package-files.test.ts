import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hasPackage, injectNamespace, stripNamespace, usesOf } from '../src/metadata/namespace.js'
import { changeFiles, convert, withPackage, type FileChange } from '../src/metadata/source.js'
import { cleanMetaXml, transforms } from '../src/metadata/transforms.js'
import { DeployBundles } from '../src/tasks/deploy.js'
import { localOrg, records } from './server.js'

let project: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { project = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(project, { recursive: true, force: true })
  await close()
  close = async () => undefined
})

async function write(files: Record<string, string | Uint8Array>) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(project, name)), { recursive: true })
    await writeFile(join(project, name), content)
  }
}
const read = async (directory: string) => Object.fromEntries(await Promise.all(
  (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [path.slice(directory.length + 1).replaceAll(sep, '/'), await readFile(path, 'latin1')] as const
  })))
const packaged = (changes: FileChange[], path = 'src') => withPackage(join(project, path), project, async directory => {
  await changeFiles(directory, changes)
  return read(directory)
})

const manifest = '<?xml version="1.0"?><Package><types><members>___NAMESPACE___Probe</members><name>ApexClass</name></types><version>64.0</version></Package>'
const apexMeta = '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n    <apiVersion>64.0</apiVersion>\n    <packageVersions>\n        <namespace>x</namespace>\n    </packageVersions>\n</ApexClass>\n'
const tokens = '%%%NAMESPACE%%%A %%%NAMESPACE_DOT%%%B %%%NAMESPACE_OR_C%%%:d %%%NAMESPACED_ORG%%%E %%%NAMESPACED_ORG_OR_C%%%:f'

it.each([undefined, 'true'])('restores the conversion flag (%s) on success and failure', async previous => {
  vi.stubEnv('SF_APPLY_REPLACEMENTS_ON_CONVERT', previous)
  await write({ 'force-app/main/default/classes/Probe.cls': 'public class Probe {}',
    'force-app/main/default/classes/Probe.cls-meta.xml': apexMeta })
  const run = () => convert(join(project, 'force-app'), 'metadata', join(project, 'out'))
  await run()
  expect(process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT).toBe(previous)
  const { MetadataConverter } = await import('@salesforce/source-deploy-retrieve')
  vi.spyOn(MetadataConverter.prototype, 'convert').mockRejectedValueOnce(new Error('conversion stopped'))
  await expect(run()).rejects.toThrow('conversion stopped')
  expect(process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT).toBe(previous)
})

it('leaves out the tests and editor settings beside Lightning web components', async () => {
  const kept = { 'src/package.xml': manifest, 'src/lwc/probe/probe.js': 'a', 'src/lwc/probe/parts/part.js': 'b', 'src/lwc/probe/probe.js-meta.xml': '<a/>' }
  await write({ ...kept, 'src/lwc/jsconfig.json': '{}', 'src/lwc/.eslintrc.json': '{}', 'src/lwc/probe/__tests__/probe.test.js': 'c', 'src/lwc/__mocks__/x.js': 'd' })
  expect(Object.keys(await packaged([])).sort()).toEqual(Object.keys(kept).map(name => name.slice(4)).sort())
})

it('packages DX Lightning components without Jest files even when there is no .forceignore', async () => {
  const bundle = 'force-app/main/default/lwc/probe'
  await write({
    [`${bundle}/probe.js`]: 'export default class Probe {}',
    [`${bundle}/probe.js-meta.xml`]: '<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>64.0</apiVersion></LightningComponentBundle>',
    [`${bundle}/parts/part.js`]: 'export const part = 1',
    [`${bundle}/__tests__/probe.test.js`]: "import 'lwc'",
    [`${bundle}/parts/__mocks__/part.js`]: 'mock',
  })
  const before = await read(project)
  const files = await packaged([], 'force-app')
  expect(Object.keys(files).sort()).toEqual(['lwc/probe/parts/part.js', 'lwc/probe/probe.js', 'lwc/probe/probe.js-meta.xml', 'package.xml'])
  expect(await read(project)).toEqual(before)
})

it('fills namespace tokens for a managed package and removes them for an unmanaged one, without touching the project', async () => {
  await write({ 'src/package.xml': manifest, 'src/classes/___NAMESPACE___Probe.cls': tokens })
  const before = await read(project)
  const managed = await packaged([injectNamespace({ namespace: 'ns', managed: true, namespacedOrg: false })])
  expect(managed['classes/ns__Probe.cls']).toBe('ns__A ns.B ns:d E c:f')
  expect(managed['package.xml']).toContain('<members>ns__Probe</members>')
  const unmanaged = await packaged([injectNamespace({ namespace: 'ns', managed: false, namespacedOrg: true })])
  expect(unmanaged['classes/Probe.cls']).toBe('A B c:d ns__E ns:f')
  expect(Object.keys(unmanaged)).toHaveLength(2)
  expect(await read(project)).toEqual(before)
})

it('converts source format, cleans package versions and strips a namespace', async () => {
  await write({
    'sfdx-project.json': '{"packageDirectories":[{"path":"force-app","default":true}],"sourceApiVersion":"63.0"}',
    'force-app/main/default/classes/Probe.cls': 'class Probe { ns__A__c a; String password; String token; }',
    'force-app/main/default/classes/Probe.cls-meta.xml': apexMeta,
  })
  const files = await packaged([stripNamespace('ns'), cleanMetaXml], 'force-app')
  expect(files['classes/Probe.cls']).toContain('{ A__c a; String password; String token; }')
  expect(files['classes/Probe.cls-meta.xml']).not.toContain('packageVersions')
  expect(files['package.xml']).toContain('<version>63.0</version>')
})

it('keeps the bytes of a binary file', async () => {
  const bytes = Uint8Array.from([0xff, 0xfe, 0x00, 0x80])
  await write({ 'src/package.xml': manifest, 'src/staticresources/a.resource': bytes })
  const files = await packaged([injectNamespace({ namespace: 'ns', managed: true, namespacedOrg: false })])
  expect(Buffer.from(files['staticresources/a.resource']!, 'latin1')).toEqual(Buffer.from(bytes))
})

it('replaces text in the named folders, and never an XML tag', async () => {
  const server = await localOrg(({ soql }) => soql && records({ Id: '00N1' }))
  close = server.close
  await write({ 'src/package.xml': manifest, 'src/layouts/a.layout': '<?xml version="1.0"?><label>label &amp; ID</label>', 'src/classes/A.cls': 'label ID' })
  const files = await packaged(await transforms([{ transform: 'find_replace', options: { patterns: [
    { find: 'label', replace: 'A & B', paths: ['layouts'] },
    { find: 'ID', replace_record_id_query: 'SELECT Id FROM Thing' },
  ] } }], server.org))
  expect(files['layouts/a.layout']).toBe('<?xml version="1.0"?><label>A &amp; B &amp; 00N1</label>')
  expect(files['classes/A.cls']).toBe('label 00N1')
  await expect(transforms(['bundle_static_resources'], server.org)).rejects.toMatchObject({ code: 'INVALID_TRANSFORM' })
})

it('fails for a missing or empty folder, and accepts a package that only deletes', async () => {
  const empty = '<Package><version>64.0</version></Package>'
  await write({ 'src/package.xml': empty, 'delete/package.xml': empty, 'delete/destructiveChanges.xml': manifest })
  await expect(packaged([], 'nowhere')).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' })
  await expect(packaged([])).rejects.toMatchObject({ code: 'NOTHING_TO_DEPLOY' })
  expect(Object.keys(await packaged([], 'delete'))).toHaveLength(2)
})

it('has nothing to do when a project has no bundles, and finds an installed package by namespace', async () => {
  const server = await localOrg(() => records({ SubscriberPackage: { NamespacePrefix: 'ns' }, SubscriberPackageVersion: {} }))
  close = server.close
  const task = new DeployBundles({ projectDir: project, org: server.org } as never, { path: 'unpackaged/pre' })
  expect(await task.run()).toMatchObject({ success: true, data: { components: 0 } })
  expect(server.received).toEqual([])
  // Without a namespace, the tokens become nothing.
  const fill = injectNamespace(await usesOf(server.org, { namespace_inject: null }))
  expect(fill('___NAMESPACE___A.cls', tokens)).toEqual({ name: 'A.cls', content: 'A B c:d E c:f' })
  expect([await hasPackage(server.org, 'ns'), await hasPackage(server.org, 'other')]).toEqual([true, false])
})
