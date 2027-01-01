import { afterEach, expect, it, vi } from 'vitest'
import { BatchApexWait, CustomSettingValueWait } from '../src/tasks/wait.js'
import { localOrg, records } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

// Skips only the pauses between polls. The requests are real.
const pauses = vi.hoisted((): number[] => [])
vi.mock('node:timers/promises', () => ({ setTimeout: async (milliseconds: number) => { pauses.push(milliseconds) } }))

/** An org that gives these answers in turn, and repeats the last one. */
async function answering(namespace: string | null, ...answers: object[][]) {
  const server = await localOrg(() => records(...answers.length > 1 ? answers.shift()! : answers[0]!), { namespace })
  close = server.close
  return server
}

const setting = (value: unknown, owner = '00D000000000001') => ({ SetupOwnerId: owner, App__Done__c: value })
const waitFor = async (value: unknown, namespace: string | null, ...answers: object[][]) => {
  const { org, received } = await answering(namespace, ...answers)
  const options = { object: '%%%NAMESPACE%%%S__c', field: '%%%NAMESPACE%%%Done__c', value, namespace_inject: 'app', managed: false }
  const result = await new CustomSettingValueWait({ projectDir: '.', org } as never, options as never).run()
  await close()
  close = async () => undefined
  return { success: result.success, asked: received.map(({ soql }) => soql) }
}

it("waits for the value in the org's default record, whatever the case of names and text", async () => {
  const query = 'SELECT SetupOwnerId, app__Done__c FROM app__S__c'
  expect(await waitFor(true, 'app', [], [setting(true, '005000000000001')], [setting(false)], [setting(true)])).toEqual({ success: true, asked: Array(4).fill(query) })
  expect((await waitFor('TRUE', 'app', [setting(true)])).asked).toHaveLength(1)
  expect((await waitFor('data import', 'app', [setting(null)], [setting('Data Import')])).asked).toHaveLength(2)
  expect((await waitFor('5', 'app', [setting(4)], [setting(5.0)])).asked).toHaveLength(2)
})

it('leaves the prefix out of an org without the namespace', async () => {
  expect((await waitFor(true, null, [{ SetupOwnerId: '00D', Done__c: true }])).asked).toEqual(['SELECT SetupOwnerId, Done__c FROM S__c'])
})

const job = (Status: string, NumberOfErrors = 0) =>
  ({ Id: '707', Status, ExtendedStatus: NumberOfErrors ? 'First error: x' : null, NumberOfErrors, JobItemsProcessed: 2, TotalJobItems: 2, CreatedDate: '2026-12-24T07:00:00.000+0000' })
const waitForJobs = async (...answers: object[][]) => {
  const { org, received } = await answering(null, ...answers)
  const result = await new BatchApexWait({ projectDir: '.', org } as never, { class_name: 'B' } as never).run()
  await close()
  close = async () => undefined
  return { ...result, received }
}

it('waits for the latest job of a class, and for the ones it starts', async () => {
  const { data, received } = await waitForJobs([job('Processing')], [job('Processing')], [job('Completed'), job('Queued')], [job('Completed'), job('Completed')])
  expect(data).toEqual({ jobs: 2, batches: 4 })
  expect(received).toHaveLength(4)
  expect(received[1]!.soql).toContain("ApexClass.Name = 'B' AND CreatedDate >= 2026-12-24T07:00:00.000Z")
})

it('waits as long between checks as poll_interval says', async () => {
  const { org } = await answering(null, [job('Queued')], [job('Queued')], [job('Queued')], [job('Completed')])
  pauses.length = 0
  await new BatchApexWait({ projectDir: '.', org } as never, { class_name: 'B', poll_interval: 7 }).run()
  expect(new Set(pauses)).toEqual(new Set([7000]))
})

it('fails when a job failed, was aborted, had a failed batch, or never existed', async () => {
  expect((await waitForJobs([job('Aborted')])).error).toMatchObject({ code: 'JOB_FAILED' })
  expect((await waitForJobs([job('Failed')])).error).toMatchObject({ code: 'JOB_FAILED' })
  expect((await waitForJobs([job('Completed', 1)])).error?.message).toContain('First error: x')
  expect((await waitForJobs([])).error).toMatchObject({ code: 'JOB_NOT_FOUND' })
})
