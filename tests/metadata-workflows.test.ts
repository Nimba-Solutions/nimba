import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { DependencyReport } from '../src/grounding/report.js'

let home: string, cwd: string
const entry = resolve('dist/cli/index.js')
const factory = 'src/classes/ShiftFactory.cls'
const handler = 'src/classes/ShiftHandler.cls'
const trigger = 'src/triggers/OnShift.trigger'
const header = 'MetadataComponentId,MetadataComponentType,MetadataComponentName,MetadataComponentNamespace,' +
  'RefMetadataComponentId,RefMetadataComponentType,RefMetadataComponentName,RefMetadataComponentNamespace'
const incoming = '01p000000000002AAA,ApexClass,BillingPortal,billing,01p000000000001AAA,ApexClass,ShiftHandler,'
const outgoing = '01p000000000001AAA,ApexClass,ShiftHandler,,01p000000000003AAA,ApexClass,ReceiptWriter,'

function cli(...args: string[]) {
  const env = { ...getDefaultEnvironment(), HOME: home, USERPROFILE: home, NO_COLOR: '1', NIMBA_POLICY: '{"modelData":"deny"}' }
  return promisify(execFile)(process.execPath, [entry, ...args], { cwd, env, windowsHide: true, timeout: 60_000 })
}

async function report(...args: string[]) {
  const { stdout } = await cli('metadata', ...args, '--json')
  return JSON.parse(stdout)
}

async function output(...args: string[]) {
  const { stdout, stderr } = await cli('metadata', ...args)
  return stdout + '\n' + stderr
}

async function file(path: string, text: string) {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), text)
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'nimba-workflows-'))
  cwd = join(home, 'project')
  await file('nimba.yml', 'tasks: {}')
  await file('sfdx-project.json', JSON.stringify({ sourceApiVersion: '64.0',
    packageDirectories: [{ path: 'src', package: 'Desk' }, { path: 'support', package: 'Support' }] }))
  await file(handler, 'public class ShiftHandler { public static void run() {} }')
  await file(trigger, 'trigger OnShift on Shift__c (after insert) { ShiftHandler.run(); }')
  await file(trigger + '-meta.xml', '<ApexTrigger><status>Active</status></ApexTrigger>')
  await file(factory, '@IsTest class ShiftFactory { static void seed() {\n  insert new Shift__c();\n} }')
  await file('src/classes/UpdateOnly.cls', 'class UpdateOnly { static void save(Shift__c row) { update row; } }')
  await file('src/classes/IndirectTest.cls', '@IsTest class IndirectTest { @IsTest static void verify() { ShiftFactory.seed(); } }')
  await file('src/classes/DirectTest.cls', '@IsTest class DirectTest { @IsTest static void verify() { ShiftHandler.run(); } }')
  await file('support/objects/Team__c.object', '<CustomObject><fields><fullName>Size__c</fullName></fields>' +
    '<listViews><fullName>Open</fullName><columns>Size__c</columns></listViews></CustomObject>')
  await file('links.csv', [header, incoming, outgoing, incoming].join('\r\n'))
})

afterAll(async () => {
  if (!home) return
  try {
    await cli('daemon', 'stop')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}, 90_000)

it('distinguishes runnable tests from factories and marks a path through trigger dispatch as possible', async () => {
  const args = ['tests', 'ShiftHandler', '--package', 'Desk']
  expect(await report(...args)).toMatchObject({
    scope: 'impacted-tests', total: 2, truncated: false,
    items: [
      { name: 'DirectTest', possible: false, chain: [{ from: 'DirectTest', to: 'ShiftHandler' }] },
      { name: 'IndirectTest', possible: true, chain: [
        { from: 'IndirectTest', to: 'ShiftFactory' },
        { from: 'ShiftFactory', to: 'OnShift', kind: 'trigger', operation: 'insert', object: 'Shift__c',
          path: factory, line: 2, possible: true },
        { from: 'OnShift', to: 'ShiftHandler', path: trigger, possible: false },
      ] },
    ],
  })
  const text = await output(...args)
  expect(text).toContain('DirectTest')
  expect(text).toContain('IndirectTest (possible)')
  expect(text).toContain('insert Shift__c')
  expect(text).toContain(factory + ':2')
  expect(await report(...args, '--depth', '2')).toMatchObject({ total: 1, items: [{ name: 'DirectTest' }] })
}, 90_000)

it('shows possible caller counts in the hotspot ranking and its text summary', async () => {
  const args = ['hotspots', '--type', 'ApexTrigger', '--depth', '1']
  expect(await report(...args)).toMatchObject({ scope: 'coupling-hotspots', total: 1, items: [
    { name: 'OnShift', package: 'Desk', incoming: 1, outgoing: 1, dependents: 1, possibleDependents: 1, score: 1 },
  ] })
  const text = await output(...args)
  expect(text).toContain('OnShift')
  expect(text).toContain('Callers 1 (1 possible)')
  expect(text).toContain('Prerequisites 1')
}, 90_000)

it('explains DML impact by event without introducing a deployment dependency on the trigger', async () => {
  const impact = await report('impact', 'OnShift')
  expect(impact.items).toMatchObject([{ name: 'ShiftFactory', via: 'OnShift', ambiguous: true,
    activation: { operation: 'insert', object: 'Shift__c', path: factory, line: 2 } }])
  const text = await output('impact', 'OnShift')
  expect(text).toContain('insert Shift__c may fire OnShift')
  expect(text).toContain(factory + ':2')
  expect(text).not.toContain('UpdateOnly')
  const graph: DependencyReport = await report('dependencies', './' + factory, '--direction', 'uses')
  expect(graph.nodes.map(item => item.name)).not.toContain('OnShift')
  expect(graph.edges).toContainEqual(expect.objectContaining({ role: 'dml-insert', reference: 'Shift__c', path: factory }))
}, 90_000)

it('selects every member in one combined object file with a project-relative Windows path', async () => {
  const graph: DependencyReport = await report('dependencies', 'support\\objects\\Team__c.object')
  const names = graph.nodes.filter(node => graph.seeds.includes(node.id)).map(node => node.name).sort()
  expect(names).toEqual(['Team__c', 'Team__c.Open', 'Team__c.Size__c'])
  expect(graph.edges).toContainEqual(expect.objectContaining({ role: 'column', reference: 'Team__c.Size__c', resolution: 'resolved' }))
}, 90_000)

it('imports a directional Bulk export offline and keeps labels and warnings consistent in JSON, HTML and text', async () => {
  const args = ['dependencies', handler, '--bulk', 'links.csv', '--direction', 'used-by']
  const graph: DependencyReport = await report(...args, '--html', 'map.html')
  expect(graph.bulk).toMatchObject({ checked: graph.seeds, references: [{
    from: { namespace: 'billing', name: 'BillingPortal', type: 'ApexClass' },
    to: { name: 'ShiftHandler', type: 'ApexClass' },
  }] })
  expect(graph.bulk?.warnings.join(' ')).toContain('completeness')
  const html = await readFile(join(cwd, 'map.html'), 'utf8')
  const embedded = html.match(/<script type="application\/json" id="data">([^<]+)<\/script>/)![1]!
  expect(JSON.parse(embedded).bulk).toEqual(graph.bulk)
  expect(html).not.toMatch(/01p000000000002AAA|ReceiptWriter/)
  const text = await output(...args)
  expect(text).toContain('billing ApexClass BillingPortal')
  expect(text).toContain('completeness')
  expect(text).not.toContain('ReceiptWriter')
}, 90_000)

it.each([
  ['malformed', header + '\n' + incoming + '\n"private-value'],
  ['unrecognized', 'Name,Other\nprivate-value,item'],
])('rejects %s CSV without writing HTML or printing input data', async (name, csv) => {
  await file(name + '.csv', csv)
  const run = cli('metadata', 'dependencies', 'ShiftHandler', '--bulk', name + '.csv', '--html', name + '.html')
  await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining('Salesforce dependency export') })
  await expect(run).rejects.toMatchObject({ stderr: expect.not.stringContaining('private-value'), stdout: '' })
  await expect(readFile(join(cwd, name + '.html'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 90_000)
