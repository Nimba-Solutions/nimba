import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installPackage } from '../src/packages/install.js'
import { SalesforceJobs } from '../src/salesforce/jobs.js'
import { localOrg, records, type Received } from './server.js'

const versionId = '04t000000000001AAA'
const accepted = { id: '0Hf000000000001AAA', success: true, errors: [] }
const error = (errorCode: string) => Response.json([{ errorCode, message: 'Private server message' }], { status: 400 })
let folder: string
let close: () => Promise<unknown>
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'nimba-propagation-')) })
afterEach(async () => {
  await close()
  await rm(folder, { recursive: true, force: true })
})

async function setup(reply: (request: Received) => unknown) {
  const server = await localOrg(request => {
    if (request.soql?.includes('InstalledSubscriberPackage') || request.soql?.includes("'IN_PROGRESS'")) return records()
    return reply(request)
  })
  close = server.close
  const jobs = new SalesforceJobs(join(folder, 'jobs.json'))
  const warn = vi.fn()
  const run = (retries = 2, password?: string, signal?: AbortSignal) => jobs.track('test', () =>
    installPackage(server.org, { versionId }, { password },
      { logger: { ...noopLogger, warn }, retries, retry_interval: 0, retry_interval_add: 0, signal }))
  const writes = () => server.received.filter(request => request.method === 'POST')
  return { run, jobs, warn, writes, received: server.received }
}

it('waits for subscriber propagation before recording an intent or sending the first install', async () => {
  const statuses = ['PACKAGE_UNAVAILABLE_ZIP', 'PACKAGE_UNAVAILABLE_CRC', 'NO_ERRORS_DETECTED']
  const { jobs, received, run, warn, writes } = await setup(({ method, soql }) => {
    if (soql?.includes('InstallValidationStatus')) return records({ InstallValidationStatus: statuses.shift() })
    return method === 'POST' ? accepted : records({ Status: 'SUCCESS' })
  })
  await expect(run()).resolves.toBe(true)
  expect(received.filter(request => request.soql?.includes('InstallValidationStatus'))).toHaveLength(3)
  expect(warn).toHaveBeenCalledTimes(2)
  expect(writes()).toHaveLength(1)
  expect(jobs.list()).toMatchObject([{ state: 'succeeded' }])
})

it('stops at the retry bound without any write or pending job', async () => {
  const { run, jobs, warn, writes } = await setup(() => error('PACKAGE_UNAVAILABLE'))
  await expect(run(1)).rejects.toMatchObject({ code: 'PACKAGE_INSTALL_FAILED',
    message: 'Salesforce package version is not yet available.\nPACKAGE_UNAVAILABLE' })
  expect(warn).toHaveBeenCalledOnce()
  expect(writes()).toHaveLength(0)
  expect(jobs.list()).toEqual([])
})

it('continues if the validation field is unsupported and closes a rejected submission before retrying', async () => {
  let submissions = 0
  const { run, jobs } = await setup(({ method, soql }) => {
    if (soql?.includes('InstallValidationStatus')) return error('INVALID_FIELD')
    if (method === 'POST') return submissions++ ? accepted : error('PACKAGE_UNAVAILABLE')
    return records({ Status: 'SUCCESS' })
  })
  await expect(run()).resolves.toBe(true)
  expect(jobs.list().map(job => job.state)).toEqual(['failed', 'succeeded'])
})

it('never resubmits an accepted request on a failed status read', async () => {
  const { run, jobs, writes } = await setup(({ method, soql }) => {
    if (soql?.includes('InstallValidationStatus')) return records()
    if (method === 'POST') return accepted
    return error('PACKAGE_UNAVAILABLE')
  })
  await expect(run()).rejects.toThrow()
  expect(writes()).toHaveLength(1)
  expect(jobs.list()).toMatchObject([{ state: 'accepted', salesforceId: accepted.id }])
})

it('treats an invalid version reference as a final rejection, even when retries remain', async () => {
  const { run, jobs, warn, writes } = await setup(({ method }) =>
    method === 'POST' ? error('INVALID_CROSS_REFERENCE_KEY') : records())
  await expect(run()).rejects.toMatchObject({ code: 'PACKAGE_INSTALL_FAILED',
    message: expect.stringContaining('INVALID_CROSS_REFERENCE_KEY') })
  expect(warn).not.toHaveBeenCalled()
  expect(writes()).toHaveLength(1)
  expect(jobs.list()).toMatchObject([{ state: 'failed' }])
})

it('preserves ambiguous submission intent when the connection drops', async () => {
  const { run, jobs, writes } = await setup(({ method }) => method === 'POST' ? undefined : records())
  await expect(run()).rejects.toThrow()
  expect(writes()).toHaveLength(1)
  expect(jobs.list()).toMatchObject([{ state: 'intent' }])
})

it('stops at mixed failures and never exposes the installation key in queries or errors', async () => {
  const key = 'private-install-key'
  const { run, received, warn, writes } = await setup(({ method }) => method === 'POST' ? accepted :
    records({ Status: 'ERROR', Errors: { errors: [
      { message: 'This package is not yet available' }, { message: 'invalid cross reference id ' + key },
    ] } }))
  await expect(run(2, key)).rejects.toMatchObject({ message: expect.stringContaining('invalid cross reference id [hidden]') })
  expect(received.some(request => request.soql?.includes(key))).toBe(false)
  expect(writes()).toHaveLength(1)
  expect(warn).not.toHaveBeenCalled()
})

it('honors cancellation during the availability wait', async () => {
  const controller = new AbortController()
  const { run, warn, writes } = await setup(() => records({ InstallValidationStatus: 'UNINSTALL_IN_PROGRESS' }))
  warn.mockImplementation(() => controller.abort())
  await expect(run(2, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(writes()).toHaveLength(0)
})
