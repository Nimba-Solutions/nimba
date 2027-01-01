import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import JSZip from 'jszip'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { addToken } from '../../hosted/admin.js'
import { addRelease, findRelease } from '../../hosted/catalog.js'
import { checkSchema, migrate, readSchema } from '../../hosted/database.js'
import { stepsOf } from '../../hosted/install-page.js'
import { removeRecord, setRecord, type Row } from '../../hosted/records.js'
import { keepCopy } from '../../hosted/release-folders.js'
import { releasePage } from '../../hosted/release-page.js'
import { createSite } from '../../hosted/web.js'
import { openRelease } from '../../src/publisher/release.js'
import type { Finding } from '../../src/publisher/preflight.js'
import { startPostgres } from './postgres.js'
import { offerRelease, publishRelease } from './release.js'

let postgres: Awaited<ReturnType<typeof startPostgres>>
let site: Server
let releasesDir: string
beforeAll(async () => {
  postgres = await startPostgres()
  releasesDir = await mkdtemp(join(tmpdir(), 'nimba-releases-'))
  site = createSite({ db: db(), publicUrl: new URL('https://publisher.example.com'), app: { clientId: 'x', redirectUri: 'x', loginUrl: () => 'x' }, releasesDir }).listen(0, '127.0.0.1')
  await once(site, 'listening')
}, 60_000)
afterAll(async () => {
  site.closeAllConnections()
  site.close()
  await postgres.stop()
  await rm(releasesDir, { recursive: true, force: true })
})
const db = () => postgres.database
const folders: { remove: () => Promise<void> }[] = []
async function offer(...args: Parameters<typeof offerRelease> extends [unknown, ...infer Rest] ? Rest : never) {
  const release = await offerRelease(db(), ...args)
  folders.push(release)
  return release
}
afterEach(async () => {
  await db().query('truncate products, categories, allowlists, installs, api_tokens, attempts cascade')
  await Promise.all(folders.splice(0).map(folder => folder.remove()))
})

async function request(path: string, init: RequestInit = {}) {
  const address = site.address()
  if (!address || typeof address === 'string') throw new Error('The site is not listening.')
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: 'manual', ...init })
  return { status: response.status, location: response.headers.get('location'), headers: response.headers, text: await response.text() }
}
const get = async (path: string) => (await request(path)).text
const oneStep = '\n      1: { task: execute_anon, options: { apex: A(); }, ui_options: { name: Set up } }'

it('lists products by category, and leaves out what is unlisted, empty, only a beta or restricted', async () => {
  await offer('1.0.0')
  await setRecord(db(), 'categories/sales', { title: 'For sales', description: 'Tools for **teams**.' })
  await setRecord(db(), 'products/sales-setup', { category: 'sales', summary: 'Gets you started' })
  await setRecord(db(), 'products/empty', { title: 'Nothing yet', description: 'x' })
  const page = await get('/')
  expect(page).toMatch(/<h2>For sales<\/h2>\s*<p>Tools for <strong>teams<\/strong>\.<\/p>/)
  expect(page).toContain('href="/products/sales-setup"')
  expect(page).toContain('Gets you started')
  expect(page).not.toContain('Nothing yet')

  await setRecord(db(), 'allowlists/pilots', {})
  for (const [path, hide, show] of [
    ['products/sales-setup', { listed: 'false' }, { listed: 'true' }],
    ['products/sales-setup', { visible_to: 'pilots' }, { visible_to: '' }],
    ['categories/sales', { listed: 'false' }, { listed: 'true' }],
    ['versions/sales-setup/1.0.0', { beta: 'true' }, { beta: 'false' }],
  ] as [string, Row, Row][]) {
    await setRecord(db(), path, hide)
    expect(await get('/')).not.toContain('sales-setup')
    await setRecord(db(), path, show)
    expect(await get('/')).toContain('sales-setup')
  }
})

it('does not call beta versions other versions when there is no version besides them', async () => {
  await offer('1.0.0-beta.1', undefined, { beta: true })
  const page = await get('/products/sales-setup')
  expect(page).toContain('Only beta versions are available so far.')
  expect(page).not.toContain('Other versions')
})

it('leads the latest links past betas and unlisted versions, which still have pages', async () => {
  const stable = await offer('1.0.0')
  const beta = await offer('2.0.0-beta.1', undefined, { beta: true })
  const quiet = await offer('1.1.0', undefined, { listed: false })
  expect((await request('/products/sales-setup/latest')).location).toBe(`/releases/${stable.digest}`)
  const page = await get('/products/sales-setup')
  expect(page).toMatch(/2\.0\.0-beta\.1<\/a> <span class="tag">Beta/)
  expect(page).not.toContain('1.1.0')
  expect(await get('/products/sales-setup/2.0.0-beta.1')).toContain(`href="/releases/${beta.digest}">Install version 2.0.0-beta.1`)
  expect(await get(`/releases/${beta.digest}`)).toContain('This version is a beta.')
  expect(await get('/products/sales-setup/1.1.0')).toContain(quiet.digest)
  expect(await request('/products/sales-setup/9.9.9')).toMatchObject({ status: 404 })
})

it('keeps every link working after a product and a plan are renamed', async () => {
  const release = await offer('1.0.0')
  await setRecord(db(), 'plans/sales-setup/install', { slug: 'full' })
  await setRecord(db(), 'products/sales-setup', { slug: 'sales-kit' })
  await setRecord(db(), 'products/sales-kit', { slug: 'sales-pack' })
  expect(await request('/products/sales-setup/1.0.0/install')).toMatchObject({ status: 308, location: '/products/sales-pack/1.0.0/install' })
  expect(await request('/products/sales-pack/1.0.0/install')).toMatchObject({ status: 303, location: `/releases/${release.digest}` })
  expect(await request('/products/sales-pack/latest/full')).toMatchObject({ status: 303, location: `/releases/${release.digest}` })
  // A name that still leads somewhere cannot be given to something else.
  await expect(setRecord(db(), 'products/sales-kit', { title: 'Another', description: 'x' })).rejects.toMatchObject({ code: 'SLUG_TAKEN' })
  await setRecord(db(), 'products/sales-pack', { slug: 'sales-setup' })
  expect(await request('/products/sales-setup')).toMatchObject({ status: 200 })
})

it('offers several plans of one version, the main one first', async () => {
  const main = await offer('1.0.0')
  await setRecord(db(), 'plans/sales-setup/upgrade', { title: 'Upgrade', tier: 'secondary' })
  await setRecord(db(), 'plans/sales-setup/repair', { title: 'Repair', listed: false })
  const [upgrade, repair] = [await offer('1.0.0', oneStep, { plan: 'upgrade' }), await offer('1.0.0', oneStep.replace('A()', 'B()'), { plan: 'repair' })]
  const page = await get('/products/sales-setup')
  expect(page).toContain(`<a class="primary" href="/releases/${main.digest}">Install version 1.0.0</a>`)
  expect(page).toContain(`<li><a href="/releases/${upgrade.digest}">Upgrade</a></li>`)
  expect(page).not.toContain('Repair')
  expect((await request('/products/sales-setup/latest/repair')).location).toBe(`/releases/${repair.digest}`)
  expect(await get(`/releases/${upgrade.digest}`)).toContain('<h1>Sales Setup 1.0.0: Upgrade</h1>')
  await expect(setRecord(db(), 'plans/sales-setup/repair', { tier: 'primary' })).rejects.toMatchObject({ message: expect.stringContaining('already has a plan of this tier') })
  await expect(offer('1.0.0', oneStep.replace('A()', 'C()'), { plan: 'upgrade' })).rejects.toMatchObject({ code: 'RELEASE_OFFERED' })
  await expect(offer('1.0.0', oneStep.replace('A()', 'C()'), { plan: 'missing' })).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' })
})

it('takes the plan and its messages from a release that carries them', async () => {
  const { remove, folder } = await publishRelease('1.0.0')
  folders.push({ remove })
  await setRecord(db(), 'products/sales-setup', { title: 'Sales Setup', description: 'x' })
  const plan = { title: 'Try it out', slug: 'trial', tier: 'secondary', allowed_org_providers: ['devhub'], preflight_message: 'Made for a new org.' }
  const file = join(folder, 'release.json')
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')) as object, plan }))
  const { digest } = await addRelease(db(), 'sales-setup', folder)
  await setRecord(db(), 'plans/sales-setup/trial', { preflight_message: 'From the operator.' })
  expect((await request('/products/sales-setup/latest/trial')).location).toBe(`/releases/${digest}`)
  const page = await get(`/releases/${digest}`)
  expect(page).toContain('<h1>Sales Setup 1.0.0: Try it out</h1>')
  expect(page).toContain('<p>From the operator.</p><p>Made for a new org.</p>')
  // It installs only in orgs that this site makes, so there is nothing to sign in to.
  expect(page).not.toContain('Sign in with Salesforce')
  // This site has no Dev Hub to make an org with.
  expect(page).toContain('this site cannot create one now. Tell the publisher who sent you the link.')
})

it('lets an admin leave out a step that a check makes optional, and hides one that a check hides', async () => {
  const { digest } = await offer('1.0.0', `
      1: { task: execute_anon, options: { apex: A(); }, ui_options: { name: Sample records } }
      2: { task: execute_anon, options: { apex: B(); }, ui_options: { name: Old reports } }`)
  const viewer = { id: randomUUID(), org_id: '00D000000000001AAA', org_name: 'Acme', org_kind: 'scratch', username: 'a@example.com', administers: true, instance_url: '', made_here: false } as const
  const release = (await findRelease(db(), digest, undefined))!
  const findings: Finding[] = [{ path: '1', action: 'optional', message: 'You have records already.' }, { path: '2', action: 'hide', message: '' }]
  const page = releasePage({ ...release, suits: true }, { state: 'signed-in', connection: viewer }, true, { checks: { id: 'x', findings } }, null).body.text
  expect(page).toMatch(/value="1" form="install" checked> Sample records/)
  expect(page).toContain('You have records already.')
  expect(page).not.toContain('Old reports')
  const install = { id: 'x', release_digest: digest, org_id: '', status: 'done', message: null, running: false, cancel_requested: false, share_id: null } as const
  expect(stepsOf(release, { ...install, hidden: ['2'] }, []).map(step => step.path)).toEqual(['1'])
})

it('shows a restricted product to nobody who has not signed in to an org on its list', async () => {
  const release = await offer('1.0.0')
  await setRecord(db(), 'allowlists/pilots', { instructions: 'Write to [us](mailto:us@example.com).' })
  await setRecord(db(), 'products/sales-setup', { visible_to: 'pilots' })
  for (const path of ['/products/sales-setup', `/releases/${release.digest}`]) {
    const page = await get(path)
    expect(page).toContain('Write to <a href="mailto:us@example.com">us</a>.')
    expect(page).toContain('Sign in with Salesforce')
    for (const text of [page, await get('/api' + path)]) {
      expect(text).not.toContain('Gets a sales team')
      expect(text).not.toContain('Give you access')
    }
  }
})

it('shows what operators write as text, except the markdown it knows', async () => {
  const release = await offer('1.0.0')
  await setRecord(db(), 'plans/sales-setup/install', {
    preflight_message: '## Before\n<script>alert(1)</script>\n- one\n- `two`\n\n[bad](javascript:alert(1)) [good](https://example.com/?a=1&b="2")' })
  const page = await get(`/releases/${release.digest}`)
  expect(page).toContain('<h3>Before</h3><p>&lt;script&gt;alert(1)&lt;/script&gt;</p><ul><li>one</li><li><code>two</code></li></ul>')
  expect(page).toContain('[bad](javascript:alert(1)) <a href="https://example.com/?a=1&amp;b=&quot;2&quot;">good</a>')
})

it('serves the pictures and names that the operator set, and no picture that can hold a script', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  await offer('1.0.0')
  const { icon } = await setRecord(db(), 'products/sales-setup', { icon: `data:image/png;base64,${png.toString('base64')}` })
  await setRecord(db(), 'site', { name: 'Acme Installer', copyright: '© Acme' })
  const page = await get('/')
  expect(page).toContain('<title>Products · Acme Installer</title>')
  expect(page).toContain('© Acme')
  expect(page).toContain(`<img class="mark" src="/images/${icon as string}"`)
  const image = await request(`/images/${icon as string}`)
  expect(image.headers.get('content-type')).toBe('image/png')
  expect(image.headers.get('cache-control')).toContain('immutable')
  await expect(setRecord(db(), 'products/sales-setup', { icon: `data:image/svg+xml;base64,${png.toString('base64')}` })).rejects.toMatchObject({ code: 'INVALID_FIELDS' })
  await setRecord(db(), 'site', { name: 'Nimba Publisher', copyright: '' })
})

it('refuses to remove what customers may still be using', async () => {
  await offer('1.0.0')
  await expect(removeRecord(db(), 'products/sales-setup')).rejects.toMatchObject({ code: 'INVALID_FIELDS' })
  await expect(removeRecord(db(), 'installs/x')).rejects.toMatchObject({ code: 'READ_ONLY' })
})

const authorized = async (days = 1) => ({ authorization: `Bearer ${await addToken(db(), 'ci', days)}` })

it('answers the admin API only with a token that works', async () => {
  await offer('1.0.0')
  const headers = await authorized()
  expect(await request('/admin/products')).toMatchObject({ status: 401 })
  expect(await request('/admin/products', { headers: { authorization: 'Bearer nimba_x' } })).toMatchObject({ status: 401 })
  expect(JSON.parse((await request('/admin/products', { headers })).text)).toMatchObject([{ slug: 'sales-setup' }])
  expect(await request('/admin/products/sales-setup', { method: 'PATCH', headers, body: JSON.stringify({ summary: 'New' }) })).toMatchObject({ status: 200 })
  expect(JSON.parse((await request('/admin/products/sales-setup', { headers })).text)).toMatchObject({ summary: 'New' })
  expect(await request('/admin/products/none', { headers })).toMatchObject({ status: 404 })
  expect(JSON.parse((await request('/admin/tokens', { headers })).text)).toEqual([{ name: 'ci', created_at: expect.any(String), expires_at: expect.any(String) }])
  await db().query("update api_tokens set expires_at = now()")
  expect(await request('/admin/products', { headers })).toMatchObject({ status: 401 })
})

async function zipOf(folder: string): Promise<JSZip> {
  const zip = new JSZip()
  for (const file of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) zip.file(relative(folder, join(file.parentPath, file.name)).replaceAll('\\', '/'), await readFile(join(file.parentPath, file.name)))
  }
  return zip
}

it('offers a release that a build server uploads, and keeps nothing of one it refuses', async () => {
  const release = await publishRelease('3.0.0')
  folders.push(release)
  const headers = await authorized()
  const upload = async (zip: JSZip, query = '?product=sales-setup&beta=true') =>
    request(`/admin/releases${query}`, { method: 'POST', headers, body: new Uint8Array(await zip.generateAsync({ type: 'uint8array' })) })
  expect(JSON.parse((await upload(await zipOf(release.folder))).text)).toMatchObject({ error: 'PRODUCT_NOT_FOUND' })
  await setRecord(db(), 'products/sales-setup', { title: 'Sales Setup', description: 'x' })

  const changed = await zipOf(release.folder)
  changed.file('files/sfdx-project.json', '{ }')
  expect(await upload(changed)).toMatchObject({ status: 400 })
  const broken = await zipOf(release.folder)
  broken.file('release.json', '{}')
  expect(await upload(broken)).toMatchObject({ status: 400 })
  const outside = await zipOf(release.folder)
  outside.file('../outside.txt', 'x', { createFolders: false })
  expect(JSON.parse((await upload(outside)).text)).toMatchObject({ error: 'RELEASE_INVALID', message: expect.stringContaining('unsafe path') })

  const { status, text } = await upload(await zipOf(release.folder))
  const { digest } = JSON.parse(text) as { digest: string }
  expect({ status, page: await get(`/releases/${digest}`) }).toEqual({ status: 201, page: expect.stringContaining('This version is a beta.') })
  expect(await readdir(releasesDir)).toEqual([digest])
})

it('keeps its own copy of a release folder, without the logs of installs from it', async () => {
  const release = await publishRelease('3.0.1')
  await mkdir(join(release.folder, 'installs'))
  const kept = await keepCopy(releasesDir, release.folder)
  await release.remove()
  expect((await openRelease(kept)).version).toBe('3.0.1')
  expect((await readdir(kept)).sort()).toEqual(['files', 'release.json'])
  await rm(kept, { recursive: true })
})

it('reports its health and its numbers', async () => {
  expect(await request('/health')).toMatchObject({ status: 503, text: '{"database":true,"worker":false}' })
  await db().query('insert into workers (id) values (gen_random_uuid())')
  expect(await request('/health')).toMatchObject({ status: 200 })
  const { text } = await request('/admin/metrics', { headers: await authorized() })
  expect(text).toContain('# TYPE nimba_installs_queued gauge\nnimba_installs_queued 0\n')
  expect(text).toContain('nimba_workers 1\n')
})

it('applies each version of the tables once, also when two deployments start together', async () => {
  const schema = [...await readSchema(), 'create table later (x integer)']
  await expect(checkSchema(db())).resolves.toBeUndefined()
  expect((await Promise.all([migrate(db(), schema), migrate(db(), schema)])).sort()).toEqual([0, 1])
  // This program is older than the tables now.
  await expect(checkSchema(db())).rejects.toThrow('Install a newer nimba-publisher.')
  await db().query('drop table later')
  await db().query(`delete from schema_versions where version = ${schema.length}`)
})
