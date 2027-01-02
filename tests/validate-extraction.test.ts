import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as stage from '../src/grounding/stage.js'
import { readManifest, writeManifest } from '../src/metadata/xml.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { runInOrg, writeFiles } from './metadata.js'
import { isDeploy } from './soap.js'

let directory: string
const source = 'desk/main/default/classes/Shift.cls'
const files = { [source]: 'public class Shift {}', [source + '-meta.xml']: '<ApexClass/>' }
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-extraction-'))
  await writeFiles(directory, {
    'nimba.yml': 'tasks: {}',
    'sfdx-project.json': JSON.stringify({ sourceApiVersion: '64.0', packageDirectories: [{ path: 'desk' }, { path: 'shared' }] }),
    ...files,
    'desk/main/default/classes/Other.cls': 'public class Other {}',
    'desk/main/default/classes/Other.cls-meta.xml': '<ApexClass/>',
    'shared/classes/External.cls': 'public class External {}',
    'shared/classes/External.cls-meta.xml': '<ApexClass/>',
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})
const run = (components: string | string[], kind: OrgKind = 'scratch') =>
  runInOrg(directory, { kind }, (project, org) => project.runTask('validate_extraction', { components }, { org }))

it('submits only selected members across packages for a check-only deployment with local Apex tests', async () => {
  const { result, deployed, received } = await run('Shift, External')
  expect(result.error).toBeUndefined()
  const body = received.find(isDeploy)?.body
  expect(body).toContain('<checkOnly>true</checkOnly>')
  expect(body).toContain('<testLevel>RunLocalTests</testLevel>')
  expect(deployed).toHaveLength(1)
  expect(Object.keys(deployed[0]!).sort()).toEqual(['classes/External.cls', 'classes/External.cls-meta.xml',
    'classes/Shift.cls', 'classes/Shift.cls-meta.xml', 'package.xml'])
  expect(readManifest(deployed[0]!['package.xml']!)).toEqual({ ApexClass: ['External', 'Shift'] })
  expect(deployed[0]!['package.xml']).toContain('<version>64.0</version>')
})

it('uses the screened bytes even if source changes after planning', async () => {
  const snapshot = await stage.extractionSource(directory, ['Shift'])
  vi.spyOn(stage, 'extractionSource').mockResolvedValue(snapshot)
  await writeFiles(directory, { [source]: 'public class Changed {}' })
  const { result, deployed } = await run(['Shift'])
  expect(result.error).toBeUndefined()
  expect(result.data).toEqual({ validation_id: '0Af000000000001', components: 1 })
  expect(deployed[0]!['classes/Shift.cls']).toContain('public class Shift {}')
})

it.each(['sandbox', 'production'] as const)('rejects a %s org before preparing the plan', async kind => {
  const plan = vi.spyOn(stage, 'extractionSource')
  const { result, received } = await run('Shift', kind)
  expect(result.error).toMatchObject({ code: 'SCRATCH_REQUIRED' })
  expect(plan).not.toHaveBeenCalled()
  expect(received).toEqual([])
})

it.each([['*'], ['Other'], ['Shift', 'Other'], ['Shift', 'Shift']])('rejects a plan with invalid or mismatched members %s', async (...names) => {
  vi.spyOn(stage, 'extractionSource').mockResolvedValue({
    files: new Map(Object.entries(files)), manifest: writeManifest({ ApexClass: names }, '64.0'), blockers: [],
  })
  const { result, received } = await run('Shift')
  expect(result.error).toMatchObject({ code: 'METADATA_MANIFEST' })
  expect(received).toEqual([])
})

it('blocks a partial file set before contacting Salesforce', async () => {
  await rm(join(directory, source + '-meta.xml'))
  const { result, received } = await run('Shift')
  expect(result.error).toMatchObject({ code: 'METADATA_PARTIAL' })
  expect(received).toEqual([])
})

it('validates a field on a standard object without adding another field on that object', async () => {
  const field = (name: string) => '<CustomField><fullName>' + name + '__c</fullName><label>' + name + '</label><type>Date</type></CustomField>'
  await writeFiles(directory, {
    'desk/objects/Account/fields/Visit__c.field-meta.xml': field('Visit'),
    'desk/objects/Account/fields/Review__c.field-meta.xml': field('Review'),
  })
  const { result, deployed } = await run('Account.Visit__c')
  expect(result.error).toBeUndefined()
  expect(readManifest(deployed[0]!['package.xml']!)).toEqual({ CustomField: ['Account.Visit__c'] })
  expect(deployed[0]!['objects/Account.object']).toContain('Visit__c')
  expect(deployed[0]!['objects/Account.object']).not.toContain('Review__c')
})

it('rejects a split source file before submitting an embedded sibling field', async () => {
  await writeFiles(directory, {
    'desk/objects/Account.object': '<CustomObject><fields><fullName>Visit__c</fullName></fields>'
      + '<fields><fullName>Review__c</fullName></fields></CustomObject>',
  })
  const { result, received } = await run('Account.Visit__c')
  expect(result.error).toMatchObject({ code: 'METADATA_SPLIT' })
  expect(received).toEqual([])
})

it('rejects unsafe paths even in an otherwise valid snapshot', async () => {
  const snapshot = await stage.extractionSource(directory, ['Shift'])
  snapshot.files.set('../classes/Other.cls', 'class Other {}')
  vi.spyOn(stage, 'extractionSource').mockResolvedValue(snapshot)
  const { result, received } = await run('Shift')
  expect(result.error).toMatchObject({ code: 'METADATA_PROJECT' })
  expect(received).toEqual([])
})

it('stops when conversion adds an unplanned component', async () => {
  const snapshot = await stage.extractionSource(directory, ['Shift'])
  snapshot.files.set('desk/classes/Other.cls', 'public class Other {}')
  snapshot.files.set('desk/classes/Other.cls-meta.xml', '<ApexClass/>')
  vi.spyOn(stage, 'extractionSource').mockResolvedValue(snapshot)
  const { result, received } = await run('Shift')
  expect(result.error).toMatchObject({ code: 'METADATA_MANIFEST' })
  expect(received).toEqual([])
})

it('rejects partially indexed Lightning bundles', async () => {
  await writeFiles(directory, {
    'desk/lwc/shiftInfo/shiftInfo.js': 'export default class ShiftInfo {}',
    'desk/lwc/shiftInfo/shiftInfo.js-meta.xml': '<LightningComponentBundle/>',
    'desk/lwc/shiftInfo/shiftInfo.css': 'div { color: blue; }',
  })
  const { result, received } = await run('shiftInfo')
  expect(result.error).toMatchObject({ code: 'METADATA_PARTIAL' })
  expect(received).toEqual([])
})
