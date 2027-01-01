import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LoadCustomSettings } from '../src/tasks/load-custom-settings.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

async function load(yaml: string) {
  await writeFile(join(projectDir, 'settings.yml'), yaml)
  const { org, received, close: stop } = await localOrg(({ soql, body }) => {
    if (soql?.includes('FROM Tree__c')) return records({ Id: 'a01', SetupOwnerId: '00D000000000001' })
    if (soql?.includes("'Sales'")) return records({ Id: '00eSales' })
    if (soql) return records()
    return body.records.map((_: unknown, index: number) => ({ success: true, id: `new${index}`, errors: [] }))
  })
  close = stop
  const result = await new LoadCustomSettings({ projectDir, org, logger: noopLogger } as never, { settings_path: 'settings.yml' }).run()
  return { result, writes: received.filter(({ body }) => body).map(({ method, path, body }) => [method, path.replace(/^.*composite\//, ''), body.records.map(({ attributes, ...record }: Record<string, unknown>) => record)]) }
}

it('writes a list setting by name, and a hierarchy setting by where it applies', async () => {
  const { result, writes } = await load(`
List__c: { First: { Size__c: 1 }, Second: }
Tree__c:
  - { location: org, data: { Size__c: 2 } }
  - { location: { profile: Sales }, data: { Size__c: 3 } }
`)
  expect(result.success).toBe(true)
  expect(writes).toEqual([
    ['PATCH', 'sobjects/List__c/Name', [{ Name: 'First', Size__c: 1 }, { Name: 'Second' }]],
    ['PATCH', 'sobjects', [{ id: 'a01', Size__c: 2 }]],
    ['POST', 'sobjects', [{ Size__c: 3, SetupOwnerId: '00eSales' }]],
  ])
})

it.each([
  ['Tree__c: [{ location: { profile: Nobody }, data: {} }]', 'OWNER_NOT_FOUND'],
  ['Tree__c: [{ location: everywhere, data: {} }]', 'INVALID_SETTINGS'],
])('writes nothing when a later setting is wrong: %s', async (wrong, code) => {
  const { result, writes } = await load(`List__c: { First: { Size__c: 1 } }\n${wrong}`)
  expect(result.error).toMatchObject({ code })
  expect(writes).toEqual([])
})
