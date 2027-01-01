import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OrgLock } from '../src/publisher/org-lock.js'
import type { Org } from '../src/salesforce/org.js'
import { localOrg, lockAnswers } from './server.js'

let state: ReturnType<typeof lockAnswers>
let org: Org
let close: () => Promise<unknown>
beforeEach(async () => {
  state = lockAnswers()
  ;({ org, close } = await localOrg(() => undefined, { lock: state }))
})
afterEach(() => close())

const times = { refresh: 100, stale: 600 }
const take = (more: { own?: string; times?: typeof times } = {}) => OrgLock.take(org, { logger: noopLogger, lost: new AbortController(), times, ...more })

it('refuses a second install while the first one refreshes its lock', async () => {
  const first = await take()
  await expect(take()).rejects.toMatchObject({ code: 'INSTALL_RUNNING' })
  await first!.release()
  expect(state.held).toBeUndefined()
})

it('takes the lock of an install that died, and refuses the writes of one that only slept', async () => {
  const slept = await take({ times: { refresh: 1_000, stale: 600 } })
  const second = await take()
  expect(state.held!.Id).toBe(second!.id)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
  await expect(slept!.confirm()).rejects.toMatchObject({ code: 'INSTALL_RUNNING' })
  vi.restoreAllMocks()
  await slept!.release()
  expect(state.held!.Id).toBe(second!.id)
  await second!.release()
})

it('goes on with a warning in an org that has no such record, and fails for any other reason', async () => {
  const warn = vi.fn()
  const refuse = (errorCode: string) => { state.answer = () => Response.json([{ errorCode, message: errorCode }], { status: 400 }) }
  refuse('INVALID_TYPE')
  await expect(OrgLock.take(org, { logger: { ...noopLogger, warn }, lost: new AbortController(), times })).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledOnce()
  refuse('REQUEST_LIMIT_EXCEEDED')
  await expect(take()).rejects.toThrow('REQUEST_LIMIT_EXCEEDED')
})
