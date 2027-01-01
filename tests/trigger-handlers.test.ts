import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Org } from '../src/salesforce/org.js'
import { SetTDTMHandlerStatus } from '../src/tasks/trigger-handlers.js'
import { runInOrg, writeFiles } from './metadata.js'
import { records, type Received } from './server.js'

let directory: string
let active: Record<string, boolean>
let refuse: boolean
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'nimba.yml': 'tasks: {}' })
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, directory)
  active = { a01: true, a02: false, a03: true }
  refuse = false
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

const names: Record<string, [string, string]> = { a01: ['Contact', 'One'], a02: ['Contact', 'Two'], a03: ['Account', 'One'] }

/** An org with three handlers, where only the second object name exists. */
function answer({ method, soql, body }: Received) {
  if (method === 'GET' && !soql) return { sobjects: [{ name: 'Account' }, { name: 'Trigger_Handler__c' }] }
  if (soql) return records(...Object.entries(names).map(([Id, [object, name]]) => ({ Id, Object__c: object, Class__c: name, Active__c: active[Id] })))
  if (refuse) return body.records.map(() => ({ success: false, errors: [{ statusCode: 'LOCKED', message: 'Busy.' }] }))
  for (const row of body.records) active[row.id] = row.Active__c
  return body.records.map(({ id }: { id: string }) => ({ id, success: true, errors: [] }))
}
const run = async (task: string, options: object = {}) =>
  (await runInOrg(directory, { reply: answer }, (project, org) => project.runTask(task, { namespace: 'npsp', ...options }, { org }))).result
const remembered = () => existsSync(join(directory, '.nimba/trigger-handlers/00D000000000001.yml'))

it('turns every handler off, and restores the ones that were on, even after a second run', async () => {
  expect(await run('disable_tdtm_trigger_handlers', { handlers: ['Account'] })).toMatchObject({ data: { changed: ['Account:One'] } })
  expect((await run('disable_tdtm_trigger_handlers')).data).toEqual({ changed: ['Contact:One'] })
  expect(active).toEqual({ a01: false, a02: false, a03: false })
  expect((await run('restore_tdtm_trigger_handlers')).data).toEqual({ changed: ['Contact:One', 'Account:One'] })
  expect(active).toEqual({ a01: true, a02: false, a03: true })
  expect((await run('restore_tdtm_trigger_handlers')).error).toMatchObject({ code: 'NOTHING_TO_RESTORE' })
})

it('remembers the handlers before it changes them, so that a refused change can be restored', async () => {
  refuse = true
  expect((await run('disable_tdtm_trigger_handlers')).error).toMatchObject({ code: 'PARTIAL_WRITE' })
  expect(remembered()).toBe(true)
  refuse = false
  active = { a01: false, a02: false, a03: false }
  expect((await run('restore_tdtm_trigger_handlers')).data).toEqual({ changed: ['Contact:One', 'Account:One'] })
})

it('uses a file of the project, which other orgs can share, or remembers nothing', async () => {
  await writeFiles(directory, { 'status.yml': 'other: { "Contact:One": true }' })
  const file = { restore_file: 'status.yml' }
  expect((await run('disable_tdtm_trigger_handlers', { handlers: 'Contact:One', ...file })).data).toEqual({ changed: ['Contact:One'] })
  await run('restore_tdtm_trigger_handlers', file)
  expect(await readFile(join(directory, 'status.yml'), 'utf8')).toBe("other:\n  Contact:One: true\n")
  expect((await run('disable_tdtm_trigger_handlers', { handlers: 'Two', active: true, restore_file: false })).data).toEqual({ changed: ['Contact:Two'] })
  expect(remembered()).toBe(false)
  // Passes over a name that the org does not have, and never takes it for all of them.
  expect((await run('disable_tdtm_trigger_handlers', { handlers: ['Typo', 'Account'] })).data).toEqual({ changed: ['Account:One'] })
  expect((await run('disable_tdtm_trigger_handlers', { handlers: 'Typo' })).data).toEqual({ changed: [] })
})

it('remembers the handlers in the folder of an install', async () => {
  await runInOrg(directory, { reply: answer }, async (_, name) => {
    const context = { projectDir: directory, stateDir: join(directory, 'installs'), org: await Org.connect(name) }
    const set = (options: object) => new SetTDTMHandlerStatus(context as never, options).run()
    await set({})
    expect([remembered(), existsSync(join(directory, 'installs/trigger-handlers/00D000000000001.yml'))]).toEqual([false, true])
    return set({ restore: true })
  })
  expect(active).toEqual({ a01: true, a02: false, a03: true })
})
