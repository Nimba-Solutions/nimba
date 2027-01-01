import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import type { Connection } from '@salesforce/core'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { addRelease } from '../../hosted/catalog.js'
import { openConnection, type Vault } from '../../hosted/connections.js'
import { setRecord } from '../../hosted/records.js'
import { hash } from '../../hosted/release-page.js'
import { advanceScratchOrg } from '../../hosted/scratch-org-maker.js'
import { readTest, requestReleaseTests } from '../../hosted/scratch-orgs.js'
import { forgetDetails } from '../../hosted/upkeep.js'
import { createSite } from '../../hosted/web.js'
import { runNextInstall, runNextPreflight } from '../../hosted/worker.js'
import { NimbaError } from '../../src/errors.js'
import { localOrg, records, type Received } from '../server.js'
import { startPostgres } from './postgres.js'
import { answerSteps, offerRelease, publishRelease } from './release.js'
import { clientSecret, startSalesforce } from './salesforce.js'

let postgres: Awaited<ReturnType<typeof startPostgres>>
let salesforce: Awaited<ReturnType<typeof startSalesforce>>
let hub: Awaited<ReturnType<typeof localOrg>>
let release: Awaited<ReturnType<typeof offerRelease>>
let site: Server
let vault: Vault
const db = () => postgres.database
const visitor = { orgId: '00D000000000009AAA', userId: '005000000000009AAA', username: 'test@new.example', administers: true }
/** The Dev Hub's record of the org it was asked for. */
let info: Record<string, unknown> | undefined
let refuses: string | undefined

beforeAll(async () => {
  postgres = await startPostgres()
  salesforce = await startSalesforce(answerSteps)
  const app = { clientId: 'the-client', redirectUri: 'x', loginUrl: () => salesforce.loginUrl }
  vault = { app: { ...app, clientSecret }, key: randomBytes(32) }
  site = createSite({ db: db(), publicUrl: new URL('https://publisher.example.com'), app }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  hub = await localOrg(({ method, path, soql, body }: Received) => {
    if (method === 'POST') {
      if (refuses) return Response.json([{ errorCode: refuses, message: 'No.' }], { status: 400 })
      info = { ...body, Id: '2SR000000000001AAA', Status: 'Creating' }
      return { id: '2SR000000000001AAA', success: true, errors: [] }
    }
    if (method === 'DELETE') { info = undefined; return new Response('{}') }
    return soql?.includes('FROM ActiveScratchOrg') ? records({ Id: '00S' }) : soql ? records(...info ? [info] : []) : path
  })
}, 60_000)
afterAll(async () => {
  site.closeAllConnections()
  site.close()
  await hub.close()
  await salesforce.stop()
  await postgres.stop()
})
beforeEach(async () => {
  release = await offerRelease(db(), '1.0.0')
  await setRecord(db(), 'plans/sales-setup/install', { scratch_definition: { edition: 'Developer', features: ['Sites', 'Communities'], adminEmail: 'someone@else.example' }, scratch_days: 3 })
  await db().query(`insert into org_connections (id, org_id, org_kind, username, login, administers, sealed_refresh_token, dev_hub)
    values ($1, '00D000000000001AAA', 'production', 'hub@example.com', 'production', true, '', true)`, [randomUUID()])
  Object.assign(salesforce, { reply: answerSteps, writes: 0 })
  hub.received.length = 0
  info = refuses = undefined
})
afterEach(async () => {
  await db().query('truncate products, installs, org_connections, sessions, attempts, scratch_orgs cascade')
  await release.remove()
})

let cookie = ''
async function request(path: string, form?: Record<string, string>) {
  const address = site.address()
  if (!address || typeof address === 'string') throw new Error('The site is not listening.')
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`,
    { redirect: 'manual', headers: { cookie, origin: 'https://publisher.example.com' }, ...form && { method: 'POST', body: new URLSearchParams(form) } })
  cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
  return { status: response.status, text: await response.text() }
}
const ask = (form: Record<string, string> = {}) => request(`/releases/${release.digest}/scratch-org`, { email: 'visitor@example.com', ...form })

/** One turn of the worker for the org, without its pause. */
async function advance() {
  await db().query('update scratch_orgs set claimed_until = null')
  await advanceScratchOrg(db(), vault, async () => hub.org.connection as Connection)
  return (await db().query<{ status: string; email: string | null }>('select status, email from scratch_orgs')).rows[0]!
}
const madeByHub = () => { info = { ...info, Status: 'Active', ScratchOrg: visitor.orgId.slice(0, 15), SignupUsername: visitor.username, LoginUrl: 'https://new.scratch.my.salesforce.com', AuthCode: salesforce.signUp(visitor), ExpirationDate: '2099-01-01' } }
const open = (id: string, guards: Parameters<typeof openConnection>[3]) => openConnection(db(), vault, id, guards)
const never = new AbortController().signal

it('makes an org for a visitor, signs their browser in to it, and installs the release', async () => {
  await setRecord(db(), 'products/sales-setup', { agreement: 'The terms.' })
  expect((await request(`/releases/${release.digest}`)).text).toContain('deletes the org after 3 days')
  // Without the agreement nothing is made.
  await ask()
  expect((await db().query('select from scratch_orgs')).rowCount).toBe(0)
  expect(await ask({ agreed: hash('The terms.') })).toMatchObject({ status: 303 })
  expect((await request(`/releases/${release.digest}`)).text).toContain('Salesforce is creating your org.')

  expect(await advance()).toMatchObject({ status: 'creating' })
  expect(info).toMatchObject({ Edition: 'Developer', Features: 'Sites;Communities', AdminEmail: 'visitor@example.com', DurationDays: 3 })
  expect(await advance()).toMatchObject({ status: 'creating' })
  const apex: unknown[] = []
  salesforce.reply = seen => { if (seen.apex) apex.push(seen.apex); return answerSteps(seen) }
  madeByHub()
  // The address is kept only until Salesforce has sent the login to it.
  expect(await advance()).toEqual({ status: 'ready', email: null })
  expect(apex).toEqual(['System.resetPassword(UserInfo.getUserId(), true);'])
  expect(JSON.parse((await request('/api/session')).text)).toMatchObject({ state: 'signed-in', username: visitor.username })

  await advance()
  await runNextPreflight(db(), open)
  await advance()
  await runNextInstall(db(), open, never)
  expect((await db().query('select status, agreement from installs')).rows).toEqual([{ status: 'done', agreement: 'The terms.' }])
  expect(hub.received.filter(({ method }) => method === 'POST')).toHaveLength(1)
})

it('finds an org again when the answer of the Dev Hub is lost, and never asks for a second one', async () => {
  await ask()
  await advance()
  await db().query('update scratch_orgs set request_id = null')
  madeByHub()
  expect(await advance()).toMatchObject({ status: 'ready' })
  expect(hub.received.filter(({ method }) => method === 'POST')).toHaveLength(1)
})

it('tells the visitor when Salesforce makes no org', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  refuses = 'LIMIT_EXCEEDED'
  await ask()
  expect(await advance()).toMatchObject({ status: 'failed', email: null })
  expect((await request(`/releases/${release.digest}`)).text).toContain('Salesforce did not create the org.')
  log.mockRestore()

  // The message stands with the form for a new org, and not with the one for signing in.
  const page = async () => (await request(`/releases/${release.digest}`)).text
  expect(await page()).toMatch(/Sign in with Salesforce<[^]*Or try it in a new org<\/h2>\s*<p class="problem" role="alert">Salesforce did not create the org\./)
  await db().query('update org_connections set dev_hub = false')
  expect(await page()).not.toContain('new org')
  expect(await page()).toContain('Salesforce did not create the org.')
})

it("keeps what is wrong with the Dev Hub's sign-in for the operator", async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await ask()
  const refused = new NimbaError('SIGN_IN_REFUSED', 'Salesforce no longer accepts this sign-in.')
  await advanceScratchOrg(db(), vault, async () => { throw refused })
  expect(log.mock.calls).toEqual([[expect.stringContaining('The Dev Hub is not available'), refused]])
  log.mockRestore()
  const page = await request(`/releases/${release.digest}`)
  expect(page.text).toContain('Salesforce did not create the org.')
  expect(page.text).not.toContain(refused.message)
})

it('makes no org for a restricted plan, without a Dev Hub, or past the daily limits', async () => {
  const made = async () => (await db().query('select from scratch_orgs')).rowCount
  expect(await ask({ email: 'not an address' })).toMatchObject({ status: 400 })
  await setRecord(db(), 'allowlists/pilots', {})
  await setRecord(db(), 'plans/sales-setup/install', { visible_to: 'pilots' })
  expect(await ask()).toMatchObject({ status: 404 })
  await setRecord(db(), 'plans/sales-setup/install', { visible_to: '' })
  await db().query('update org_connections set dev_hub = false')
  expect(await ask()).toMatchObject({ status: 404 })
  await db().query('update org_connections set dev_hub = true')
  await setRecord(db(), 'site', { scratch_orgs_a_day: 1 })
  expect(await ask()).toMatchObject({ status: 303 })
  expect(await ask()).toMatchObject({ status: 409 })
  await setRecord(db(), 'site', { scratch_orgs_a_day: 20 })
  // Three requests from one network count, also the one that was refused.
  expect(await ask()).toMatchObject({ status: 303 })
  expect(await ask()).toMatchObject({ status: 429 })
  expect(await made()).toBe(2)
})

it('starts no test when the daily limit does not allow them all', async () => {
  const other = await publishRelease('1.1.0')
  await setRecord(db(), 'products/other', { title: 'Other', description: 'x' })
  await addRelease(db(), 'other', other.folder)
  await setRecord(db(), 'plans/other/install', { scratch_definition: { edition: 'Developer' } })
  await setRecord(db(), 'site', { scratch_orgs_a_day: 1 })
  await expect(requestReleaseTests(db())).rejects.toMatchObject({ code: 'NO_SCRATCH_ORGS' })
  expect((await db().query('select from scratch_orgs')).rowCount).toBe(0)
  expect(await requestReleaseTests(db(), 'other')).toHaveLength(1)
  await setRecord(db(), 'site', { scratch_orgs_a_day: 20 })
  await other.remove()
})

it('tests a release in an org of its own,reports the result, and deletes the org', async () => {
  const [id] = await requestReleaseTests(db(), 'sales-setup')
  await advance()
  expect(info).toMatchObject({ DurationDays: 1 })
  expect(info).not.toHaveProperty('AdminEmail')
  madeByHub()
  await advance()
  await advance()
  await runNextPreflight(db(), open)
  await advance()
  expect(await readTest(db(), id!)).toBeUndefined()
  salesforce.reply = request => request.apex ? { compiled: true, success: false, exceptionMessage: 'No sales team', line: 1, column: 1 } : answerSteps(request)
  await runNextInstall(db(), open, never)
  await advance()
  expect(await readTest(db(), id!)).toMatchObject({ product: 'sales-setup', version: '1.0.0', status: 'failed', message: expect.stringContaining('No sales team') })
  expect(await advance()).toMatchObject({ status: 'deleted' })
  expect(info).toBeUndefined()

  // Months later the site forgets what the install said about the org, and keeps that it happened.
  await db().query("update installs set finished_at = now() - interval '91 days'")
  await forgetDetails(db())
  expect((await db().query('select status, message from installs')).rows).toEqual([{ status: 'failed', message: '' }])
  expect((await db().query('select from step_logs')).rowCount).toBe(0)
  expect(JSON.stringify((await db().query('select event from install_events')).rows)).not.toContain('No sales team')
})
