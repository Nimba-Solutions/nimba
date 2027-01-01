import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { forgetUnused } from '../../hosted/connections.js'
import { cancelInstall, claimInstall, continueInstall, findInstall, installLog, readEvents, renewLease, requestInstall as requestUnchecked, type Claim } from '../../hosted/installs.js'
import { settleInstall } from '../../hosted/operator.js'
import { claimPreflight, readPreflight, requestPreflight, savePreflight } from '../../hosted/preflights.js'
import { setRecord } from '../../hosted/records.js'
import { seal } from '../../hosted/salesforce.js'
import { runNextInstall } from '../../hosted/worker.js'
import type { Finding } from '../../src/publisher/preflight.js'
import { journalWrites } from '../../src/salesforce/guards.js'
import { localOrg, records, type Received } from '../server.js'
import { startPostgres } from './postgres.js'
import { answerSteps, offerRelease } from './release.js'
import { clientSecret, startSalesforce } from './salesforce.js'

let postgres: Awaited<ReturnType<typeof startPostgres>>
let first: Awaited<ReturnType<typeof offerRelease>>
let second: typeof first
beforeAll(async () => { postgres = await startPostgres() }, 60_000)
afterAll(() => postgres.stop())
beforeEach(async () => { first = await offerRelease(db(), '1.0.0'); second = await offerRelease(db(), '2.0.0') })
afterEach(async () => {
  await db().query('truncate products, allowlists, org_connections, installs cascade')
  await Promise.all([first.remove(), second.remove()])
})
const db = () => postgres.database
const never = new AbortController().signal

async function connection(org_id = '00D000000000001AAA') {
  const id = randomUUID()
  await db().query(`insert into org_connections (id, org_id, org_kind, username, login, administers, sealed_refresh_token)
    values ($1, $2, 'scratch', 'admin@example.com', 'sandbox', true, '')`, [id, org_id])
  return { id, org_id }
}

type Requester = { id: string; org_id: string }

/** The worker's answer to the checks of a release. Returns the ID that an admin's consent names. */
async function check(digest: string, org: Requester, findings: Finding[] = []): Promise<string> {
  await requestPreflight(db(), digest, org.id, { again: true })
  const { id } = (await claimPreflight(db()))!
  await savePreflight(db(), id, findings)
  return id
}

/** Request an install in an org that has just passed the checks. */
async function requestInstall(_db: unknown, digest: string, org: Requester, leftOut?: string[]): Promise<string> {
  return (await requestUnchecked(db(), digest, org, { check: await check(digest, org), leftOut }))!
}

/** One turn of a worker, against a local org. Returns the writes the org received. */
async function work(reply: (request: Received) => unknown = answerSteps, stop = never) {
  const orgs: Awaited<ReturnType<typeof localOrg>>[] = []
  const found = await runNextInstall(db(), async (_id, guards) => {
    const local = await localOrg(reply, { guards })
    orgs.push(local)
    return local.org
  }, stop)
  await Promise.all(orgs.map(org => org.close()))
  const paths = orgs.flatMap(org => org.received).map(request => request.path)
  return { found, inserts: paths.filter(path => path.includes('/composite/sobjects')).length, apex: paths.filter(path => path.includes('/executeAnonymous')).length }
}
const expireLease = () => db().query("update installs set lease_until = now() - interval '1 second' where lease is not null")
const status = async (id: string) => (await findInstall(db(), id, '00D000000000001AAA'))?.status

/** A worker that sent a write in `step` and then died. */
async function crashIn(step: string): Promise<Claim> {
  const claim = (await claimInstall(db()))!
  const log = installLog(db(), claim.id, claim.lease)
  await log.append({ type: 'step-started', step })
  await log.append({ type: 'write-sent', step, id: 'w1', method: 'POST', path: '/x' })
  await expireLease()
  return claim
}

it('runs a requested install once', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  expect(await work()).toEqual({ found: true, inserts: 1, apex: 1 })
  expect(await status(id)).toBe('done')
  expect(await work()).toMatchObject({ found: false })
})

it('runs claims for distinct orgs concurrently with separate journals', async () => {
  const one = await connection()
  const two = await connection('00D000000000002AAA')
  const ids = [await requestInstall(db(), first.digest, one), await requestInstall(db(), second.digest, two)]
  const jobs = await Promise.all([work(), work()])
  expect(jobs).toEqual(Array(2).fill({ found: true, inserts: 1, apex: 1 }))
  for (const [index, org] of [one, two].entries()) {
    expect((await findInstall(db(), ids[index]!, org.org_id))?.status).toBe('done')
    expect(await findInstall(db(), ids[1 - index]!, org.org_id)).toBeUndefined()
  }
})

it('continues after a crash in a step that is safe to repeat', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  await crashIn('1')
  expect(await work()).toEqual({ found: true, inserts: 1, apex: 1 })
  expect(await status(id)).toBe('done')
})

it('waits for the operator after a crash in a step that is not, and then goes on', async () => {
  const org = await connection()
  const id = await requestInstall(db(), first.digest, org)
  const claim = (await claimInstall(db()))!
  await installLog(db(), id, claim.lease).append({ type: 'step-done', step: '1' })
  await expireLease()
  await crashIn('2')
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 0 })
  expect(await status(id)).toBe('waiting')
  expect(await work()).toMatchObject({ found: false })
  await expect(requestInstall(db(), second.digest, org)).rejects.toMatchObject({ code: 'ORG_BUSY', message: expect.stringContaining('is paused until its publisher has checked a step') })

  await settleInstall(db(), id, '2', { done: false, reason: 'No record of it in the org.' })
  await expect(settleInstall(db(), id, '2', { done: true, reason: '' })).rejects.toMatchObject({ code: 'NOT_WAITING' })
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 1 })
  expect(await status(id)).toBe('done')
  await requestInstall(db(), second.digest, org)
})

it('sends nothing for a worker that lost its lease', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  const stale = (await claimInstall(db()))!
  const log = installLog(db(), id, stale.lease)
  const { org, received, close } = await localOrg(answerSteps, { guards: [journalWrites({
    sending: write => log.append({ type: 'write-sent', step: '1', ...write }), answered: async () => {} })] })
  await expireLease()
  const write = () => org.connection.sobject('Account').create({ Name: 'A' })
  await expect(write()).rejects.toMatchObject({ code: 'LEASE_LOST' })
  expect(await claimInstall(db())).toMatchObject({ id })
  await expect(write()).rejects.toMatchObject({ code: 'LEASE_LOST' })
  await close()
  expect(received).toEqual([])
  expect(await readEvents(db(), id)).toEqual([])
})

it('keeps an install for a worker that renews in time, and never gives back a lost lease', async () => {
  await requestInstall(db(), first.digest, await connection())
  const claim = (await claimInstall(db()))!
  await db().query("update installs set lease_until = now() + interval '2 seconds'")
  await renewLease(db(), claim)
  const { rows: [lease] } = await db().query("select lease_until > now() + interval '20 seconds' as renewed from installs")
  expect(lease).toEqual({ renewed: true })
  await expireLease()
  await expect(renewLease(db(), claim)).rejects.toMatchObject({ code: 'LEASE_LOST' })
})

it('allows one install in an org at a time, and one worker for it', async () => {
  const [a, b] = [await connection(), await connection()]
  const [checkA, checkB] = [await check(first.digest, a), await check(second.digest, b)]
  const requests = await Promise.allSettled([requestUnchecked(db(), first.digest, a, { check: checkA }), requestUnchecked(db(), second.digest, b, { check: checkB })])
  expect(requests.map(request => request.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(requests.find(request => request.status === 'rejected')).toMatchObject({ reason: { code: 'ORG_BUSY' } })
  const elsewhere = await requestInstall(db(), first.digest, await connection('00D000000000002AAA'))
  const claims = await Promise.all([claimInstall(db()), claimInstall(db()), claimInstall(db())])
  expect(claims.filter(Boolean)).toHaveLength(2)
  expect(claims.map(claim => claim?.id)).toContain(elsewhere)
})

it('returns the install in progress to a second click', async () => {
  const org = await connection()
  const consent = { check: await check(first.digest, org) }
  const ids = await Promise.all([requestUnchecked(db(), first.digest, org, consent), requestUnchecked(db(), first.digest, org, consent)])
  expect(ids[0]).toBeDefined()
  expect(ids[0]).toBe(ids[1])
})

it('continues a failed install from the step that failed', async () => {
  const org = await connection()
  const id = await requestInstall(db(), first.digest, org)
  await work(request => request.soql?.includes('FROM PermissionSet ') ? Response.json([{ errorCode: 'INVALID_TYPE', message: 'x' }], { status: 400 }) : answerSteps(request))
  expect(await status(id)).toBe('failed')
  expect(await requestInstall(db(), first.digest, org)).toBe(id)
  expect(await work()).toMatchObject({ found: false })
  const other = await requestInstall(db(), second.digest, org)
  const failed = (await findInstall(db(), id, org.org_id))!
  await expect(continueInstall(db(), failed, org)).rejects.toMatchObject({ code: 'ORG_BUSY' })
  await work()
  expect(await status(other)).toBe('done')
  expect(await continueInstall(db(), failed, org)).toBe(id)
  expect(await work()).toEqual({ found: true, inserts: 1, apex: 1 })
  expect(await status(id)).toBe('done')
  // A click on a page that was open since the failure.
  await continueInstall(db(), failed, org)
  expect(await status(id)).toBe('done')
})

it('starts no install until recent checks have passed in the org', async () => {
  const org = await connection()
  const request = (check: string, warned?: boolean) => requestUnchecked(db(), first.digest, org, { check, warned })
  const warning: Finding = { path: '', action: 'warn', message: 'x' }
  expect(await request('')).toBeUndefined()
  expect(await request(await check(first.digest, org, [warning, { path: '1', action: 'error', message: 'y' }]), true)).toBeUndefined()
  const old = await check(first.digest, org)
  await db().query("update preflights set checked_at = now() - interval '11 minutes'")
  expect(await request(old)).toBeUndefined()
  expect(await request(await check(second.digest, org))).toBeUndefined()
  await requestPreflight(db(), first.digest, org.id)
  expect(await readPreflight(db(), first.digest, org.id)).toMatchObject({ findings: null })
  // The admin accepts the warnings of the checks that they saw, and no later ones.
  const seen = await check(first.digest, org, [warning])
  expect(await request(seen)).toBeUndefined()
  const again = await check(first.digest, org, [{ ...warning, message: 'y' }, { path: '2', action: 'hide', message: '' }])
  expect(await request(seen, true)).toBeUndefined()
  expect(await request(again, true)).toBeDefined()
  expect((await db().query('select warnings, hidden from installs')).rows).toEqual([{ warnings: ['y'], hidden: ['2'] }])
})

it('starts no install until the agreement that the product has now is accepted', async () => {
  const org = await connection()
  const consent = { check: await check(first.digest, org) }
  await setRecord(db(), 'products/sales-setup', { agreement: 'New terms.' })
  const agreed = (text: string) => createHash('sha256').update(text).digest('hex')
  expect(await requestUnchecked(db(), first.digest, org, consent)).toBeUndefined()
  expect(await requestUnchecked(db(), first.digest, org, { ...consent, agreed: agreed('Old terms.') })).toBeUndefined()
  expect(await requestUnchecked(db(), first.digest, org, { ...consent, agreed: agreed('New terms.') })).toBeDefined()
  expect((await db().query('select agreement from installs')).rows).toEqual([{ agreement: 'New terms.' }])
})

it('installs a restricted plan only in the orgs on its list, and only in the kinds of org that it supports', async () => {
  const [listed, other] = [await connection(), await connection('00D000000000002AAA')]
  await setRecord(db(), 'allowlists/pilots', { instructions: 'Ask us.' })
  await setRecord(db(), 'allowed-orgs/pilots/00D000000000001', { note: 'Our first pilot' })
  await setRecord(db(), 'plans/sales-setup/install', { visible_to: 'pilots' })
  // Nothing is checked in an org that may not install.
  await requestPreflight(db(), first.digest, other.id)
  expect(await claimPreflight(db())).toBeUndefined()
  const consent = { check: await check(first.digest, listed) }
  await setRecord(db(), 'plans/sales-setup/install', { org_kinds: 'production,sandbox' })
  expect(await requestUnchecked(db(), first.digest, listed, consent)).toBeUndefined()
  await setRecord(db(), 'plans/sales-setup/install', { org_kinds: 'scratch' })
  await db().query("update allowed_orgs set org_id = '00D000000000003'")
  expect(await requestUnchecked(db(), first.digest, listed, consent)).toBeUndefined()
  await setRecord(db(), 'allowlists/pilots', { org_kinds: 'scratch' })
  expect(await requestUnchecked(db(), first.digest, listed, consent)).toBeDefined()
})

it('takes no more installs than the queue holds', async () => {
  await setRecord(db(), 'site', { longest_queue: 1 })
  await requestInstall(db(), first.digest, await connection())
  await expect(requestInstall(db(), first.digest, await connection('00D000000000002AAA'))).rejects.toMatchObject({ code: 'SITE_BUSY' })
  await claimInstall(db())
  await requestInstall(db(), first.digest, await connection('00D000000000002AAA'))
  await setRecord(db(), 'site', { longest_queue: 100 })
})

it('finishes the step in progress when an install is cancelled, and can continue later', async () => {
  const org = await connection()
  const id = await requestInstall(db(), first.digest, org)
  let cancelled: Promise<boolean> | undefined
  expect(await work(request => { cancelled ??= cancelInstall(db(), id); return answerSteps(request) })).toEqual({ found: true, inserts: 1, apex: 0 })
  expect(await cancelled).toBe(true)
  expect(await status(id)).toBe('cancelled')
  expect(await work()).toMatchObject({ found: false })
  await continueInstall(db(), (await findInstall(db(), id, org.org_id))!, org)
  // No worker has it, so it ends at once.
  expect(await cancelInstall(db(), id)).toBe(true)
  expect(await status(id)).toBe('cancelled')
  await continueInstall(db(), (await findInstall(db(), id, org.org_id))!, org)
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 1 })
  expect(await status(id)).toBe('done')
  expect(await cancelInstall(db(), id)).toBe(false)
})

it('still asks the operator about a step that stopped partway in an install that was cancelled', async () => {
  const org = await connection()
  const id = await requestInstall(db(), first.digest, org)
  await crashIn('2')
  await cancelInstall(db(), id)
  expect(await status(id)).toBe('cancelled')
  await continueInstall(db(), (await findInstall(db(), id, org.org_id))!, org)
  await work()
  expect(await status(id)).toBe('waiting')
})

it('ignores a late answer to checks that were asked for again', async () => {
  const org = await connection()
  await requestPreflight(db(), first.digest, org.id)
  const stale = (await claimPreflight(db()))!
  await db().query("update preflights set claimed_until = now()")
  const retried = (await claimPreflight(db()))!
  await savePreflight(db(), retried.id, [{ path: '', action: 'error', message: 'old' }])
  await requestPreflight(db(), first.digest, org.id, { again: true })
  await savePreflight(db(), stale.id, [])
  expect(await readPreflight(db(), first.digest, org.id)).toMatchObject({ findings: null })
})

it('leaves out the optional steps an admin did not want, and never a required one', async () => {
  const optional = await offerRelease(db(), '3.0.0', `
      1: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { name: Access } }
      2: { task: execute_anon, options: { apex: 'x' }, ui_options: { name: Sample data, status: optional } }`)
  const org = await connection()
  const id = await requestInstall(db(), optional.digest, org, ['2'])
  expect(await work()).toEqual({ found: true, inserts: 1, apex: 0 })
  expect(await status(id)).toBe('done')
  const refused = await requestInstall(db(), optional.digest, org, ['1'])
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 0 })
  expect(await status(refused)).toBe('failed')
  await optional.remove()
})

it('refuses to offer a release with a step that has no name for customers', async () => {
  await expect(offerRelease(db(), '3.0.0', '\n      1: { task: execute_anon, options: { apex: x } }')).rejects.toMatchObject({ code: 'STEP_NAME_MISSING' })
})

it('refuses to run a release whose files changed, and names them only to the operator', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  await writeFile(join(first.folder, 'files', 'sfdx-project.json'), '{ }')
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 0 })
  expect(log.mock.calls).toEqual([[`${id} failed.`, expect.objectContaining({ message: expect.stringContaining('sfdx-project.json') })]])
  log.mockRestore()
  expect(await findInstall(db(), id, '00D000000000001AAA')).toMatchObject({ status: 'failed', message: 'Something went wrong on this site. Tell the publisher who sent you the link.' })
})

it('hides the folders of the site from a customer whose step fails', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  await work(request => request.path.endsWith('/executeAnonymous')
    ? { compiled: false, success: false, line: 1, column: 1, compileProblem: `Cannot read ${join(first.folder, 'files', 'a.cls')}` } : answerSteps(request))
  const { message } = (await findInstall(db(), id, '00D000000000001AAA'))!
  expect(message).toContain(join('[hidden]', 'files', 'a.cls'))
  expect(JSON.stringify(await readEvents(db(), id))).toContain('Cannot read [hidden]')
})

it('hands an install over when the worker is told to stop', async () => {
  const id = await requestInstall(db(), first.digest, await connection())
  const stop = new AbortController()
  const during = (request: Received) => { stop.abort(); return answerSteps(request) }
  expect(await work(during, stop.signal)).toEqual({ found: true, inserts: 1, apex: 0 })
  expect(await status(id)).toBe('active')
  expect(await work()).toEqual({ found: true, inserts: 0, apex: 1 })
})

it('finishes a step that is waiting for Salesforce when the worker is told to stop', async () => {
  const slow = await offerRelease(db(), '3.0.0', `
      1: { task: install_managed, options: { version: 04t000000000001AAA }, ui_options: { name: Install the package } }
      2: { task: execute_anon, options: { apex: 'Setup.run();' }, ui_options: { name: Set it up } }`)
  const id = await requestInstall(db(), slow.digest, await connection())
  const stop = new AbortController()
  let asked = 0
  const reply = (request: Received) => {
    if (request.path.endsWith('/PackageInstallRequest')) { stop.abort(); return { id: '0Hf', success: true, errors: [] } }
    if (request.soql?.includes('PackageInstallRequest WHERE Id')) return records({ Id: '0Hf', Status: asked++ ? 'SUCCESS' : 'IN_PROGRESS' })
    return request.soql ? records() : answerSteps(request)
  }
  expect(await work(reply, stop.signal)).toMatchObject({ apex: 0 })
  expect((await readEvents(db(), id)).at(-1)).toMatchObject({ type: 'step-done', step: '1' })
  expect(await status(id)).toBe('active')
  await slow.remove()
})

it('keeps the org connection until the install ends, and then until Salesforce has revoked its token', async () => {
  const org = await connection()
  const salesforce = await startSalesforce(answerSteps)
  salesforce.refreshTokens.set('the-token', { orgId: org.org_id, userId: '', username: '', administers: true })
  const key = randomBytes(32)
  await db().query('update org_connections set sealed_refresh_token = $1', [seal(key, org.id, 'the-token')])
  const forget = (url = salesforce.loginUrl) => forgetUnused(db(), { key, app: { clientId: 'x', clientSecret, redirectUri: 'x', loginUrl: () => url } })
  const kept = async () => [(await db().query('select from org_connections')).rowCount, salesforce.refreshTokens.size]

  await requestInstall(db(), first.digest, org)
  await forget()
  expect(await kept()).toEqual([1, 1])
  await work()
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await forget('http://127.0.0.1:1')
  expect(await kept()).toEqual([1, 1])
  expect(JSON.stringify(log.mock.calls)).not.toContain('the-token')
  log.mockRestore()
  await forget()
  expect(await kept()).toEqual([0, 0])
  await salesforce.stop()
})
