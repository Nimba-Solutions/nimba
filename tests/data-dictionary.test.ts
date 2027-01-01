import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GenerateDataDictionary } from '../src/tasks/generate-data-dictionary.js'

/** The files of each tag, by repository. */
type Repositories = Record<string, Record<string, Record<string, string>>>
let repositories: Repositories
let servers: Server[]
let tokens: Record<string, (string | undefined)[]>
let projectDir: string
let origin: string
let elsewhere: string

/** A GitHub server that has the repositories. */
async function serve(): Promise<string> {
  const server = createServer(async (request, response) => {
    const [, name = '', path = ''] = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(decodeURIComponent(request.url!)) ?? []
    const releases = repositories[name] ?? {}
    ;(tokens[name] ??= []).push(request.headers.authorization)
    if (path.startsWith('zipball/')) {
      const zip = new JSZip()
      for (const [file, content] of Object.entries(releases[path.slice(8)] ?? {})) zip.file(`root/${file}`, content)
      return void response.end(await zip.generateAsync({ type: 'nodebuffer' }))
    }
    const release = (tag_name: string) => ({ tag_name, name: tag_name, draft: false, prerelease: tag_name.endsWith('-rc') })
    const newest = Object.keys(releases).at(-1)!
    if (path === 'releases/latest') return void response.end(JSON.stringify(release(newest)))
    // GitHub refuses to list more than 1,000 releases.
    if (path.startsWith('releases?')) return void response.writeHead(422).end('{"message":"Only the first 1000 results are available."}')
    const prefix = /^git\/matching-refs\/tags\/(.*)\?/.exec(path)?.[1]
    if (prefix !== undefined) return void response.end(JSON.stringify([...Object.keys(releases), 'release/0.1-unreleased'].filter(tag => tag.startsWith(prefix)).map(tag => ({ ref: `refs/tags/${tag}` }))))
    const tag = /^releases\/tags\/(.*)$/.exec(path)?.[1]
    if (tag && releases[tag]) return void response.end(JSON.stringify(release(tag)))
    if (path.startsWith('git/ref/tags/')) return void response.end(JSON.stringify({ object: { sha: newest, type: 'commit' } }))
    response.writeHead(404).end('{}')
  })
  servers.push(server)
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
beforeEach(async () => {
  vi.stubEnv('GITHUB_TOKEN', 'secret')
  servers = []
  tokens = {}
  ;[origin, elsewhere] = [await serve(), await serve()]
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  execFileSync('git', ['init', '-q'], { cwd: projectDir })
  execFileSync('git', ['remote', 'add', 'origin', `${origin}/o/app.git`], { cwd: projectDir })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(servers.map(server => new Promise(done => { server.closeAllConnections(); server.close(done) })))
  await rm(projectDir, { recursive: true, force: true })
})

async function write(options = {}) {
  const context = { projectDir, logger: noopLogger } as never
  const result = await new GenerateDataDictionary(context, { project_name: 'App', package: { name: 'App', namespace: 'app' }, object_path: 'objects.csv', field_path: 'fields.csv', ...options }).run()
  expect(result.error).toBeUndefined()
  const rows = async (file: string) => (await readFile(join(projectDir, file), 'utf8')).trim().split('\r\n').slice(1).map(line => line.slice(1, -1).split('","'))
  return { objects: await rows('objects.csv'), fields: await rows('fields.csv') }
}

const object = (label: string, ...fields: string[]) => `<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata"><label>${label}</label>${fields.map(field => `<fields>${field}</fields>`).join('')}</CustomObject>`
const picklist = (...values: string[]) => '<fullName>Size__c</fullName><label>Size</label><type>Picklist</type>'
  + `<valueSet><valueSetDefinition>${values.map(value => `<value><fullName>${value}</fullName><label>${value}</label></value>`).join('')}</valueSetDefinition></valueSet>`
const count = '<fullName>Count__c</fullName><label>Count</label><inlineHelpText>How many</inlineHelpText><type>Number</type><precision>10</precision><scale>2</scale>'

it('says which release brought, changed and removed each object and field, in either source format', async () => {
  repositories = { 'o/app': {
    'release/1.0': { 'src/objects/Box__c.object': object('Box', picklist('S'), count), 'src/objects/Old__c.object': object('Old') },
    'release/1.9': { 'src/objects/Box__c.object': object('Box', picklist('S', 'M'), count) },
    'beta/1.10-Beta_1': { 'src/objects/Beta__c.object': object('Beta') },
    'release/1.10-rc': { 'src/objects/Candidate__c.object': object('Candidate') },
    'release/1.10': {
      'sfdx-project.json': '{}',
      'force-app/main/default/objects/Box__c/Box__c.object-meta.xml': object('Crate'),
      'force-app/main/default/objects/Box__c/fields/Size__c.field-meta.xml': `<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">${picklist('S', 'M')}</CustomField>`,
      'unpackaged/objects/Test__c/Test__c.object-meta.xml': object('Test'),
    },
  } }
  const { objects, fields } = await write()
  expect(objects).toEqual([['Crate', 'app__Box__c', '', 'App 1.0', ''], ['Old', 'app__Old__c', '', 'App 1.0', 'App 1.9']])
  expect(fields).toEqual([
    ['Crate', 'app__Box__c', 'Size', 'app__Size__c', 'Picklist', 'S; M', '', '', 'App 1.0', 'App 1.9', '', ''],
    ['Crate', 'app__Box__c', 'Count', 'app__Count__c', 'Number (8.2)', '', 'How many', '', 'App 1.0', '', '', 'App 1.10'],
  ])
})

it('leaves out protected settings unless asked', async () => {
  const hidden = object('Secret', count).replace('<label>', '<visibility>Protected</visibility><label>')
  repositories = { 'o/app': { 'release/1.0': { 'src/objects/Secret__c.object': hidden } } }
  expect(await write()).toEqual({ objects: [], fields: [] })
  expect((await write({ include_protected_schema: true })).objects).toHaveLength(1)
})

it('follows dependencies, and sends the token only to hosts that the project itself names', async () => {
  const box = { 'src/objects/Box__c.object': object('Box') }
  repositories = {
    'o/app': { 'release/1.0': box },
    'o/base': { 'release/2.0': { ...box, 'nimba.yml': `project: { package: { name: Base, namespace: base }, dependencies: [{ github: "${elsewhere}/o/deep" }] }` } },
    'o/deep': { 'release/3.0': { ...box, 'cumulusci.yml': `project: { package: { name: Deep }, dependencies: [{ github: "${origin}/o/base" }] }` } },
  }
  const { objects } = await write({ dependencies: [{ github: `${origin}/o/base` }, { namespace: 'other', version: '1.0' }] })
  expect(objects.map(([, name, , introduced]) => [name, introduced])).toEqual([['app__Box__c', 'App 1.0'], ['base__Box__c', 'Base 2.0'], ['Box__c', 'Deep 3.0']])
  expect(new Set(tokens['o/base'])).toEqual(new Set(['Bearer secret']))
  expect(new Set(tokens['o/deep'])).toEqual(new Set([undefined]))
})
