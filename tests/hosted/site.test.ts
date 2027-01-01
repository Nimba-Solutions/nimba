import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdir, readFile, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { addRelease } from '../../hosted/catalog.js'
import { settleInstall } from '../../hosted/operator.js'
import { setRecord } from '../../hosted/records.js'
import { salesforceLogin } from '../../hosted/salesforce.js'
import { createSite } from '../../hosted/web.js'
import { runWorker } from '../../hosted/worker.js'
import { records } from '../server.js'
import { startPostgres } from './postgres.js'
import { answerSteps, offerRelease } from './release.js'
import { clientSecret, startSalesforce, type Person } from './salesforce.js'

const home = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('node:fs')
  const folder = mkdtempSync(process.getBuiltinModule('node:os').tmpdir() + '/nimba-home-')
  Object.assign(process.env, { HOME: folder, USERPROFILE: folder })
  return folder
})
const publicUrl =new URL('https://publisher.example.com')
const admin: Person = { orgId: '00D000000000001AAA', userId: '005000000000001AAA', username: 'admin@one.example', administers: true }
const user: Person = { ...admin, userId: '005000000000002AAA', username: 'user@one.example', administers: false }
const stranger: Person = { orgId: '00D000000000002AAA', userId: '005000000000003AAA', username: 'admin@two.example', administers: true }

let postgres: Awaited<ReturnType<typeof startPostgres>>
let salesforce: Awaited<ReturnType<typeof startSalesforce>>
let release: Awaited<ReturnType<typeof offerRelease>>
let site: Server
let worker: Promise<void>
const stop = new AbortController()

beforeAll(async () => {
  postgres = await startPostgres()
  salesforce = await startSalesforce(answerSteps)
  release = await offerRelease(postgres.database, '1.0.0')
  const loginUrl = (login: string) => login === 'production' ? 'http://127.0.0.1:1' : `${salesforce.loginUrl}${login === 'sandbox' ? '' : `/${login}`}`
  const app = { clientId: 'the-client', redirectUri: `${publicUrl.origin}/oauth/callback`, loginUrl }
  site = createSite({ db: postgres.database, publicUrl, app, addressHeader: 'X-Forwarded-For' }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  worker = runWorker(postgres.database, { app: { ...app, clientSecret }, key: randomBytes(32) }, stop.signal, { idle: 20 })
}, 60_000)
afterAll(async () => {
  stop.abort()
  await worker
  site.closeAllConnections()
  site.close()
  await salesforce.stop()
  await postgres.stop()
  await release.remove()
  await rm(home, { recursive: true, force: true })
})
beforeEach(async () => {
  // The worker may still be saving the end of the last test's install. Without a lease it stops.
  await postgres.database.query("update installs set status = 'cancelled', finished_at = now(), lease = null, lease_until = null where status in ('active', 'waiting')")
  await vi.waitFor(async () => {
    for (const table of ['attempts', 'sessions', 'step_logs', 'install_events', 'installs', 'org_connections']) await postgres.database.query(`delete from ${table}`)
  }, { timeout: 5_000 })
  Object.assign(salesforce, { reply: answerSteps, writes: 0 })
})

/** A browser with its own cookies. */
class Browser {
  cookie = ''

  async request(path: string, { method = 'GET', form, origin = publicUrl.origin, from }: { method?: string; form?: Record<string, string> | string[][]; origin?: string; from?: string } = {}) {
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('The site is not listening.')
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, redirect: 'manual', headers: { cookie: this.cookie, ...method === 'POST' && { origin }, ...from && { 'x-forwarded-for': from } }, ...form && { body: new URLSearchParams(form) } })
    const cookie = response.headers.get('set-cookie')
    if (cookie) this.cookie = cookie.split(';')[0]!
    return { status: response.status, cookie, location: response.headers.get('location') ?? '', text: await response.text() }
  }

  async startSignIn(form: Record<string, string> = { login: 'sandbox' }, from?: string) {
    return this.request('/sign-in', { method: 'POST', form: { ...form, return_to: releasePath() }, from })
  }

  async signIn(person: Person) {
    const callback = new URL(salesforce.signIn((await this.startSignIn()).location, person))
    expect(await this.request(callback.pathname + callback.search)).toMatchObject({ status: 303, location: releasePath() })
    await this.sees(releasePath(), 'Signed in as ' + person.username)
    return this
  }

  /** Wait for the checks, then click Install with these optional steps selected. */
  async install(path = releasePath(), steps: string[] = []) {
    const { text } = await this.sees(path, '<form id="install"')
    const hidden = [...text.matchAll(/name="(check|agreed|warned)" value="([^"]*)"/g)].map(([, name, value]) => [name!, value!])
    const { status, location } = await this.request(path + '/install', { method: 'POST', form: [...hidden, ...steps.map(step => ['step', step])] })
    expect(status).toBe(303)
    return location
  }

  /** Wait until a page shows some text. */
  sees(path: string, text: string) {
    return vi.waitFor(async () => {
      const page = await this.request(path)
      expect(page.text).toContain(text)
      return page
    }, { timeout: 5_000, interval: 25 })
  }
}
const releasePath = () => `/releases/${release.digest}`
const count = async (table: string) => (await postgres.database.query(`select from ${table}`)).rowCount

it('installs a release for an admin who closes the tab and comes back', async () => {
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  salesforce.reply = async request => {
    if (request.path.endsWith('/executeAnonymous')) await held
    return answerSteps(request)
  }
  const first = new Browser()
  const before = await first.request(releasePath())
  expect(before.text).toContain('Sign in with Salesforce')
  expect(before.text).toContain('Set up the sales team')
  expect(before.text).not.toContain('execute_anon')
  await first.signIn(admin)
  expect((await first.request(releasePath())).text).toContain('Passed:</span> You have the Modify All Data permission.')
  const path = await first.install()
  expect((await first.sees(path, 'Set up the sales team</span> <span class="state">Running')).text).toContain('Reload this page to see progress.')
  await first.request('/sign-out', { method: 'POST', form: { return_to: path } })
  expect(await first.request(path)).toMatchObject({ status: 401 })
  letGo()
  const later = await new Browser().signIn(admin)
  const { text: finished } = await later.sees(path, 'Installed.')
  expect(finished).toContain('2 of 2 steps done')
  expect(finished).not.toContain('Reload this page')
  expect(salesforce.writes).toBe(2)
})

it('shows a product with its versions, and keeps one link to the latest', async () => {
  const browser = new Browser()
  expect(await browser.request('/products/sales-setup/latest')).toMatchObject({ status: 303, location: releasePath() })
  const next = await offerRelease(postgres.database, '1.1.0')
  expect(await browser.request('/products/sales-setup/latest')).toMatchObject({ status: 303, location: `/releases/${next.digest}` })
  const page = await browser.request('/products/sales-setup')
  expect(page.text).toContain('Gets a sales team &lt;started&gt;.')
  expect(page.text).toContain('Install version 1.1.0')
  expect(page.text).toContain('<a href="/products/sales-setup/1.0.0">1.0.0</a>')
  const older = await browser.request('/products/sales-setup/1.0.0')
  expect(older.text).toContain(`<a class="primary" href="${releasePath()}">Install version 1.0.0</a>`)
  expect(older.text).toContain('Version 1.1.0 is newer.')
  expect((await browser.request(releasePath())).text).toContain('Version 1.1.0 is newer.')
  expect((await browser.request(`/releases/${next.digest}`)).text).toContain('Install Sales Setup 1.1.0')
  await expect(addRelease(postgres.database, 'sales-setup', next.folder)).rejects.toMatchObject({ code: 'RELEASE_OFFERED' })
  await expect(addRelease(postgres.database, 'other', next.folder)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' })

  await setRecord(postgres.database, 'products/empty', { title: 'Empty', description: 'x' })
  expect((await browser.request('/products/empty')).text).toContain('No version is available yet.')
  expect(await browser.request('/products/empty/latest')).toMatchObject({ status: 404 })
  await postgres.database.query("delete from releases where version = '1.1.0'")
  await next.remove()
})

it("runs the publisher's checks in the org, and offers no install until they pass", async () => {
  const checked = await offerRelease(postgres.database, '2.0.0', `
      1: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { name: Give you access }, checks: [
        { when: "'npsp' not in org_config.installed_packages", action: error, message: Install NPSP first. },
        { when: org_config.scratch, action: warn, message: This is a scratch org. } ] }
      2: { task: execute_anon, options: { apex: A(); }, ui_options: { name: Turn on sharing }, checks: [{ when: org_config.scratch, action: skip, message: Scratch orgs share already. }] }
      3: { task: execute_anon, options: { apex: B(); }, ui_options: { name: Add sample data, description: Ten people., status: optional } }
      4: { task: execute_anon, options: { apex: C(); }, ui_options: { name: Add reports, status: recommended } }`)
  const path = `/releases/${checked.digest}`
  let installed: object[] = []
  const apex: (string | undefined)[] = []
  salesforce.reply = request => {
    if (request.apex) apex.push(request.apex)
    return request.soql?.includes('FROM InstalledSubscriberPackage') ? records(...installed) : answerSteps(request)
  }
  const browser = await new Browser().signIn(admin)
  const blocked = await browser.sees(path, 'Failed:</span> Install NPSP first.')
  expect(blocked.text).toContain('Warning:</span> This is a scratch org.')
  expect(blocked.text).not.toContain('<form id="install"')
  expect(await browser.request(path + '/install', { method: 'POST' })).toMatchObject({ status: 303, location: path })
  expect(await count('installs')).toBe(0)

  installed = [{ SubscriberPackage: { Id: '033', NamespacePrefix: 'npsp' }, SubscriberPackageVersion: { MajorVersion: 3, MinorVersion: 0, PatchVersion: 0, BuildNumber: 1, IsBeta: false } }]
  expect(await browser.request(path + '/check', { method: 'POST' })).toMatchObject({ status: 303, location: path })
  const ready = await browser.sees(path, '<form id="install"')
  expect(ready.text).toContain('Skipped:</span> Scratch orgs share already.')
  expect(ready.text).toMatch(/value="3" form="install"> Add sample data/)
  expect(ready.text).toMatch(/value="4" form="install" checked> Add reports/)
  const done = await browser.sees(await browser.install(path, ['3']), 'Installed.')
  expect(done.text).toContain('2 of 2 steps done')
  expect(done.text).toContain('Add reports</span> <span class="state">Skipped')
  expect(apex).toEqual(['B();'])
  await checked.remove()
})

it('keeps the cookie from scripts, and saves no token that can be read', async () => {
  const browser = new Browser()
  expect((await browser.startSignIn()).cookie).toMatch(/^__Host-nimba=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax$/)
  await browser.signIn(admin)
  const saved = await postgres.database.query('select row_to_json(s) as s, encode(c.sealed_refresh_token, \'escape\') as token from sessions s join org_connections c on c.id = connection_id')
  expect(saved.rows).toHaveLength(1)
  for (const token of salesforce.refreshTokens.keys()) expect(JSON.stringify(saved.rows)).not.toContain(token)
  expect(JSON.stringify(saved.rows)).not.toContain(browser.cookie.split('=')[1])
  await browser.sees(await browser.install(), 'Installed.')
  // The Salesforce CLI's library saves logins in the home folder unless it is told not to.
  const files = (await readdir(home, { recursive: true, withFileTypes: true })).filter(file => file.isFile())
  const texts = await Promise.all(files.map(file => readFile(join(file.parentPath, file.name), 'utf8')))
  expect(texts.filter(text => text.includes(salesforce.url))).toEqual([])
})

it('refuses a change that another site asked for', async () => {
  const browser = await new Browser().signIn(admin)
  for (const origin of ['https://evil.example', 'null', '']) {
    expect(await browser.request(releasePath() + '/install', { method: 'POST', origin })).toMatchObject({ status: 403 })
  }
  expect(await count('installs')).toBe(0)
})

it('says to shorten a form that holds too much', async () => {
  expect(await new Browser().startSignIn({ login: 'my-domain', domain: 'a'.repeat(11_000) }))
    .toMatchObject({ status: 413, text: expect.stringContaining('Go back and shorten what you typed.') })
})

it('accepts an answer from Salesforce once, and only in the browser that asked', async () => {
  const [victim, attacker] = [new Browser(), new Browser()]
  await victim.startSignIn()
  const { pathname, search } = new URL(salesforce.signIn((await attacker.startSignIn()).location, stranger))
  expect(await victim.request(pathname + search)).toMatchObject({ status: 400 })
  expect(await attacker.request(pathname + search)).toMatchObject({ status: 303 })
  expect(await attacker.request(pathname + search)).toMatchObject({ status: 400 })
})

it('signs in at the My Domain an admin pastes, and at no other site', async () => {
  const domains = {
    'acme.my.salesforce.com': 'acme.my.salesforce.com',
    ' https://ACME--dev.sandbox.lightning.force.com/lightning/page/home?x=1': 'acme--dev.sandbox.my.salesforce.com',
    'https://acme.my.salesforce-setup.com/': 'acme.my.salesforce.com',
  }
  for (const [domain, expected] of Object.entries(domains)) {
    const { location } = await new Browser().startSignIn({ login: 'my-domain', domain })
    expect(new URL(location).pathname).toBe(`/${expected}/services/oauth2/authorize`)
    expect(salesforceLogin(expected)).toBe(`https://${expected}`)
  }
  for (const domain of ['', 'my.salesforce.com', 'evil.example', 'acme.my.salesforce.com.evil.example', 'evil.example/acme.my.salesforce.com', 'https://a@evil.example/.my.salesforce.com', 'acme.my.salesforce.com:81', 'http://acme.my.salesforce.com']) {
    expect(await new Browser().startSignIn({ login: 'my-domain', domain }), domain).toMatchObject({ status: 400, cookie: null })
    expect(() => salesforceLogin(domain)).toThrow()
  }
})

it('limits how often one visitor can start to sign in', async () => {
  const start = async (from: string) => (await new Browser().startSignIn(undefined, from)).status
  for (let count = 0; count < 20; count++) expect(await start(`198.51.100.${count}, 2001:db8::${count}`)).toBe(303)
  expect(await start('198.51.100.99, 2001:db8::99')).toBe(429)
  expect(await start('2001:db8::99, 203.0.113.1')).toBe(303)
  await postgres.database.query("update attempts set at = now() - interval '10 minutes'")
  expect(await start('2001:db8::1')).toBe(303)
})

it('shows an install only to admins of its org', async () => {
  const path = await (await new Browser().signIn(admin)).install()
  // The answer is the same for an install that nobody has, and offers a way to sign in to the right org.
  const wrongOrg = await new Browser().signIn(stranger)
  const [others, none] = [await wrongOrg.request(path), await wrongOrg.request(`/installs/${randomUUID()}`)]
  expect(others).toMatchObject({ status: 404, text: expect.stringContaining('Install not found') })
  const withoutId = (text: string) => text.replace(/\/installs\/[\w-]+/g, '')
  expect({ ...none, text: withoutId(none.text) }).toEqual({ ...others, text: withoutId(others.text) })
  expect(await wrongOrg.request('/sign-out', { method: 'POST', form: { return_to: /name="return_to" value="([^"]+)"/.exec(others.text)![1]! } })).toMatchObject({ location: path })
  expect((await wrongOrg.request(path)).text).toContain('Sign in with Salesforce')
  const browser = await new Browser().signIn(user)
  expect(await browser.request(path)).toMatchObject({ status: 403 })
  expect((await browser.request(releasePath())).text).toContain('Failed:</span> You need the Modify All Data permission.')
  expect(await browser.request(releasePath() + '/install', { method: 'POST' })).toMatchObject({ status: 403 })
})

it('says when a session ended or Salesforce refused the sign-in', async () => {
  const browser = await new Browser().signIn(admin)
  const path = await browser.install()
  await postgres.database.query("update sessions set expires_at = now() - interval '1 second'")
  const expired = await browser.request(path)
  expect(expired.status).toBe(401)
  expect(expired.text).toContain('Your session ended.')
  const { searchParams } = new URL((await browser.startSignIn()).location)
  await browser.request(`/oauth/callback?error=access_denied&state=${searchParams.get('state')}`)
  expect((await browser.request(releasePath())).text).toContain('Salesforce did not sign you in.')

  // Salesforce answers this when the org does not have the site's External Client App.
  await setRecord(postgres.database, 'site', { sign_in_package: '04t000000000001AAA' })
  const again = new URL((await browser.startSignIn()).location).searchParams
  await browser.request(`/oauth/callback?error=OAUTH_EC_APP_NOT_FOUND&state=${again.get('state')}`)
  expect((await browser.request(releasePath())).text).toContain('href="https://test.salesforce.com/packaging/installPackage.apexp?p0=04t000000000001AAA"')
})

it('keeps a session while it is used, for 30 minutes after that, and never longer than 8 hours', async () => {
  const browser = await new Browser().signIn(admin)
  const minutes = async () => Number((await postgres.database.query('select extract(epoch from expires_at - now()) / 60 as minutes from sessions')).rows[0].minutes)
  expect(await minutes()).toBeCloseTo(30, 0)
  await postgres.database.query("update sessions set expires_at = now() + interval '5 minutes'")
  await browser.request(releasePath())
  expect(await minutes()).toBeCloseTo(30, 0)
  await postgres.database.query("update sessions set expires_at = now() + interval '5 minutes', ends_at = now() + interval '10 minutes'")
  await browser.request(releasePath())
  expect(await minutes()).toBeCloseTo(10, 0)
})

it('asks for the agreement and the warnings on the page, and installs only when both are accepted', async () => {
  const warned = await offerRelease(postgres.database, '2.1.0', `
      1: { task: execute_anon, options: { apex: A(); }, ui_options: { name: Set up }, checks: [{ when: org_config.scratch, action: warn, message: This is a scratch org. }] }`)
  await setRecord(postgres.database, 'products/sales-setup', { agreement: 'You accept **everything**.' })
  const path = `/releases/${warned.digest}`
  const browser = await new Browser().signIn(admin)
  const { text } = await browser.sees(path, 'You accept <strong>everything</strong>.')
  expect(text).toContain('name="warned" value="yes" required')
  const [, check = ''] = /name="check" value="([^"]+)"/.exec(text)!
  const [, agreed = ''] = /name="agreed" value="([^"]+)"/.exec(text)!
  for (const form of [[['check', check], ['agreed', agreed]], [['check', check], ['warned', 'yes']]]) {
    expect(await browser.request(path + '/install', { method: 'POST', form })).toMatchObject({ status: 303, location: path })
  }
  await browser.sees(await browser.install(path), 'Installed.')
  await setRecord(postgres.database, 'products/sales-setup', { agreement: '' })
  await warned.remove()
})

it('shows the log of each step to admins of the org, without anything that signs in', async () => {
  salesforce.reply = request => request.path.endsWith('/executeAnonymous')
    ? { compiled: true, success: false, line: 1, column: 1, exceptionMessage: 'Bad session 00D000000000001AAA!AQEAQ.secret_token', exceptionStackTrace: null } : answerSteps(request)
  const browser = await new Browser().signIn(admin)
  const path = await browser.install()
  await browser.sees(path, 'What went wrong')
  const { rows } = await postgres.database.query<{ step: string; lines: string }>('select step, lines from step_logs')
  expect(rows.map(row => row.step)).toContain('1')
  const { text } = await browser.request(path)
  expect(text).toContain('<details id="log-1">')
  expect(text).not.toContain('secret_token')

  // Someone with the shared link sees the steps, and nothing about the org.
  await browser.request(path + '/share', { method: 'POST' })
  const [, shared = ''] = /href="https:\/\/publisher\.example\.com(\/shared\/[^"]+)"/.exec((await browser.request(path)).text)!
  const outside = await new Browser().request(shared)
  expect(outside.text).toContain('Set up the sales team</span> <span class="state">Stopped partway')
  expect(outside.text).toContain('What went wrong')
  for (const hidden of ['<details', admin.username, admin.orgId, '<form', 'secret_token']) expect(outside.text).not.toContain(hidden)
  await browser.request(path + '/unshare', { method: 'POST' })
  expect(await new Browser().request(shared)).toMatchObject({ status: 404 })
})

it('cancels an install from its page, and continues it from there', async () => {
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  salesforce.reply = async request => {
    if (request.soql?.includes('FROM PermissionSet ')) await held
    return answerSteps(request)
  }
  const browser = await new Browser().signIn(admin)
  const path = await browser.install()
  await browser.sees(path, 'Give you access</span> <span class="state">Running')
  await browser.request(path + '/cancel', { method: 'POST' })
  await browser.sees(path, 'The step in progress finishes first.')
  letGo()
  await browser.sees(path, 'Cancelled.')
  await browser.request(path + '/continue', { method: 'POST' })
  await browser.sees(path, '2 of 2 steps done')
  expect(salesforce.writes).toBe(2)
})

it('gives the same facts as JSON, with a reference when something broke', async () => {
  const browser = await new Browser().signIn(admin)
  const path = await browser.install()
  await browser.sees(path, 'Installed.')
  expect(JSON.parse((await browser.request('/api' + path)).text)).toMatchObject({ status: 'done', steps: [{ path: '1', state: 'Done' }, { path: '2', state: 'Done' }] })
  expect(JSON.parse((await browser.request('/api/session')).text)).toMatchObject({ state: 'signed-in', org_name: 'Company of admin@one.example' })
  expect(await new Browser().request('/api' + path)).toMatchObject({ status: 401 })
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { status, text } = await browser.request('/products/sales-setup/%zz')
  const [, reference] = /link: ([0-9a-f-]{36})\./.exec(text)!
  expect(status).toBe(500)
  expect(JSON.stringify(log.mock.calls)).toContain(reference)
  log.mockRestore()
})

it('says when an install finished without a step that failed', async () => {
  const lenient = await offerRelease(postgres.database, '4.0.0', `
      1: { task: execute_anon, options: { apex: A(); }, ignore_failure: true, ui_options: { name: Add sample data } }
      2: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { name: Give you access } }`)
  salesforce.reply = request => request.path.endsWith('/executeAnonymous') ? { compiled: false, success: false, line: 1, column: 1, compileProblem: 'No.' } : answerSteps(request)
  const browser = await new Browser().signIn(admin)
  const done = await browser.sees(await browser.install(`/releases/${lenient.digest}`), 'Installed.')
  expect(done.text).toContain('The install continued without the steps marked Failed.')
  await lenient.remove()
})

it('shows what went wrong, and what to do when a step stopped partway', async () => {
  const answersApex = (answer: object) => { salesforce.reply = request => request.path.endsWith('/executeAnonymous') ? { line: 1, column: 1, ...answer } : answerSteps(request) }
  answersApex({ compiled: false, success: false, compileProblem: '<b>No sales team</b>' })
  const browser = await new Browser().signIn(admin)
  const path = await browser.install()
  const failed = await browser.sees(path, 'What went wrong')
  expect(failed.text).toContain('&lt;b&gt;No sales team&lt;/b&gt;')
  // Apex that starts may do something that Salesforce cannot undo, so its failure needs a person.
  answersApex({ compiled: true, success: false, exceptionMessage: 'No sales team' })
  expect(await browser.request(path + '/continue', { method: 'POST' })).toMatchObject({ status: 303, location: path })
  const id = path.split('/').at(-1)!
  const paused = await browser.sees(path, `<dd>${id}</dd><dt>Step</dt><dd>2</dd>`)
  expect(paused.text).toContain('The error: No sales team')
  // Only the publisher can settle a step.
  expect(paused.text).not.toContain('settle')
  // The page of another release leads to it too.
  const next = await offerRelease(postgres.database, '1.1.0')
  expect((await browser.request(`/releases/${next.digest}`)).text).toContain(`Another install from this site is paused in this org. <a href="${path}">See what to do</a>`)
  await postgres.database.query("delete from releases where version = '1.1.0'")
  await next.remove()
  await settleInstall(postgres.database, id, '2', { done: true, reason: 'The team exists.' })
  await browser.sees(path, 'Installed.')
  expect(salesforce.writes).toBe(3)
})
