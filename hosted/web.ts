import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { z } from 'zod'
import { NimbaError } from '../src/errors.js'
import { administer } from './admin.js'
import { currentSlug, findDigest, findProduct, findRelease, listPlans, readCatalog, type OfferedRelease, type Viewer } from './catalog.js'
import type { Queryable, Database } from './database.js'
import { frame, type Html } from './html.js'
import { assets, readCookie, readForm, send, setCookie, visitorAddress, type Answer } from './http.js'
import { installPage, stepsOf } from './install-page.js'
import { cancelInstall, continueInstall, findInstall, findShared, installInProgress, lastInstall, readEvents, requestInstall, shareInstall, type InstallRow } from './installs.js'
import { countAttempt, networkOf, type Limited } from './limits.js'
import { catalogPage, problemPage, productPage, restrictedProductPage, signedIn, signInPage } from './pages.js'
import { readPreflight, requestPreflight } from './preflights.js'
import { hash, installsItself, isOptional, mayInstall,releasePage, releasePath, type OrgView } from './release-page.js'
import { myDomain } from './salesforce.js'
import { requestScratchOrg, scratchOrgTerms } from './scratch-orgs.js'
import { acceptAnswer, endSession, readSession, startSignIn, type Session, type SignedIn, type SignInApp } from './sessions.js'
import { readImage, readSite } from './site.js'
import { readStepLogs } from './step-logs.js'
import { readHealth } from './upkeep.js'

/**
 * `addressHeader` is the header in which the operator's proxy puts the visitor's address. Releases sent to
 * the admin API are saved in `releasesDir`.
 */
export type Site = { db: Database; app: SignInApp; publicUrl: URL; addressHeader?: string; releasesDir?: string }

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const productRoute = /^\/products\/([\w-]+)(?:\/([^/]+)(?:\/([\w-]+))?)?$/
const releaseRoute = /^\/releases\/([0-9a-f]{64})(?:\/(install|check|scratch-org))?$/
const installRoute = new RegExp(`^/installs/(${uuid})(?:/(continue|cancel|share|unshare))?$`)
const sharedRoute = new RegExp(`^/shared/(${uuid})$`)
const imageRoute = /^\/images\/([0-9a-f]{64})$/

export function createSite(site: Site): Server {
  return createServer((request, response) => {
    answer(site, request).catch(problem).then(async result => {
      if (!('view' in result)) return send(response, result)
      if (request.url!.startsWith('/api/')) return send(response, { status: result.status, data: result.data ?? {} })
      send(response, { status: result.status, page: frame(await readSite(site.db), result.view).text })
    }).catch(error => {
      console.error('The website could not answer.', error)
      response.destroy()
    })
  })
}

const failure = (status: number, title: string, message: string, account?: Html): Answer => ({ status, view: problemPage(title, message, account), data: { error: title, message } })

function problem(error: unknown): Answer {
  if (error instanceof NimbaError && error.code === 'REQUEST_TOO_LARGE') return failure(413, 'This did not work', 'The form holds too much text. Go back and shorten what you typed.')
  if (error instanceof NimbaError) return failure(409, 'This did not work', `${error.message} Go back and try again later.`)
  const reference = randomUUID()
  console.error(`A request failed. Reference: ${reference}.`, error)
  return failure(500, 'Something went wrong', `Try again in a minute. If it happens again, send this reference to the publisher who sent you the link: ${reference}. An install in progress continues.`)
}

const notFound = failure(404, 'Page not found', 'Check that the link is complete.')
/** The same answer whether another org has the install or none does. */
const noInstall = (id: string, connection: SignedIn) => failure(404, 'Install not found',
  'This org has no install at this link. Sign out, then sign in to the org that the install is for.', signedIn(`/installs/${id}`, connection))
const badDomain = failure(400, 'Check the My Domain address', 'This site needs an address such as acme.my.salesforce.com. Open your org, copy the address from the browser, then go back and paste it.')
const badEmail = failure(400, 'Check the email address', 'Salesforce sends the login of the new org to it. Go back and correct it.')
const tooMany: Partial<Record<Limited, Answer>> = {
  'sign-in': failure(429, 'Too many sign-ins', 'Your network has started too many sign-ins in a short time. Try again in 10 minutes.'),
  check: failure(429, 'Too many checks', 'Your org has been checked too many times in a short time. Go back and try again in 10 minutes.'),
  'scratch-org': failure(429, 'Too many new orgs', 'Your network has asked for too many orgs today. Try again tomorrow.'),
}
const notAdmin = (path: string, connection: SignedIn) => failure(403, 'Permission needed',
  'You need the Modify All Data permission in this org. Ask someone who has it to open the link.', signedIn(path, connection))

async function answer(site: Site, request: IncomingMessage): Promise<Answer> {
  const { db, publicUrl } = site
  const url = new URL(request.url ?? '/', publicUrl)
  if (url.pathname.startsWith('/admin/')) return administer(db, request, url, visitorAddress(request, site.addressHeader), site.releasesDir)
  const token = readCookie(request)
  if (request.method === 'POST') return change(site, request, url.pathname, token)
  if (request.method !== 'GET') return notFound
  if (url.pathname === '/oauth/callback') return finishSignIn(db, url.searchParams, token)
  if (url.pathname === '/health') return checkHealth(db)
  const file = assets[url.pathname]
  if (file) return file
  const [, image] = url.pathname.match(imageRoute) ?? []
  if (image) return showImage(db, image)
  // The API gives what each page says as JSON, at the same path.
  return showPage(site, url.pathname.replace(/^\/api(?=\/)/, ''), token)
}

const sessionOf = async (db: Queryable, token: string | undefined): Promise<Session> => token ? readSession(db, token) : { state: 'none' }
const viewerOf = (session: Session): Viewer => session.state === 'signed-in' ? session.connection : undefined

async function showPage({ db, publicUrl }: Site, path: string, token: string | undefined): Promise<Answer> {
  const [session, returning] = [await sessionOf(db, token), token !== undefined]
  if (path === '/') {
    const [profile, categories] = [await readSite(db), await readCatalog(db, viewerOf(session))]
    return { status: 200, view: catalogPage(profile, categories), data: { name: profile.name, categories } }
  }
  if (path === '/session') return { status: 200, data: describeSession(session) }
  const [, slug, version, plan] = path.match(productRoute) ?? []
  if (slug) return showProduct(db, slug, version && decodeURIComponent(version), plan, path, session, returning)
  const [, digest, onRelease] = path.match(releaseRoute) ?? []
  if (digest && !onRelease) return showRelease(db, digest, session, returning)
  const [, shared] = path.match(sharedRoute) ?? []
  if (shared) return showShared(db, shared)
  const [, install, onInstall] = path.match(installRoute) ?? []
  return install && !onInstall ? showInstall(db, install, session, returning, publicUrl) : notFound
}

const describeSession = (session: Session) => session.state !== 'signed-in' ? session
  : { state: session.state, username: session.connection.username, org_id: session.connection.org_id, org_name: session.connection.org_name, org_kind: session.connection.org_kind, administers: session.connection.administers }

async function checkHealth(db: Queryable): Promise<Answer> {
  const health = await readHealth(db)
  return { status: health.database && health.worker ? 200 : 503, data: health }
}

async function showImage(db: Queryable, name: string): Promise<Answer> {
  const image = await readImage(db, name)
  return image ? { file: image.bytes, type: image.type, keep: true } : notFound
}

async function finishSignIn(db: Queryable, query: URLSearchParams, token: string | undefined): Promise<Answer> {
  const returnTo = token && await acceptAnswer(db, token, { state: query.get('state') ?? '', code: query.get('code'), error: query.get('error') })
  if (returnTo) return { redirect: returnTo }
  return failure(400, 'Sign-in expired', 'Open the link that the publisher sent you, and sign in again.')
}

/** A product, one version of it, or a link to a plan, which leads to the release. */
async function showProduct(db: Queryable, slug: string, version: string | undefined, plan: string | undefined, path: string, session: Session, returning: boolean): Promise<Answer> {
  const viewer = viewerOf(session)
  const product = await findProduct(db, slug, viewer)
  if (!product) {
    const current = await currentSlug(db, slug)
    return current ? { redirect: path.replace(slug, current), permanent: true } : notFound
  }
  if (version === 'latest' || plan) {
    const digest = await findDigest(db, slug, version!, plan)
    return digest ? { redirect: releasePath(digest) } : notFound
  }
  const { title, instructions, allowed, versions } = product
  if (!allowed) return { status: 200, view: restrictedProductPage(product, path, session, returning), data: { slug, title, allowed, instructions } }
  const shown = versions.find(offered => offered.version === (version ?? product.latest))
  if (version !== undefined && !shown) return notFound
  const plans = shown ? await listPlans(db, slug, shown.version, viewer) : []
  return { status: 200, view: productPage(product, shown, plans), data: { ...product, versions: versions.filter(({ listed }) => listed), version: shown, plans } }
}

async function showRelease(db: Queryable, digest: string, session: Session, returning: boolean): Promise<Answer> {
  const release = await findRelease(db, digest, viewerOf(session))
  if (!release) return notFound
  const org = session.state === 'signed-in' && release.allowed ? await viewOrg(db, release, session.connection) : {}
  const { scratch_org_agreement: siteTerms } = await readSite(db)
  const { title, version, allowed, instructions } = release
  return {
    status: 200, view: releasePage(release, session, returning, org, siteTerms),
    data: allowed ? { ...release, findings: org.checks?.findings, last_install: org.last && { id: org.last.id, status: org.last.status } } : { digest, title, version, allowed, instructions },
  }
}

/** The publisher's checks start on their own for an admin who could install. They only read the org. */
async function viewOrg(db: Queryable, release: OfferedRelease, connection: SignedIn): Promise<OrgView> {
  const org = { last: await lastInstall(db, release.digest, connection.org_id), busy: await installInProgress(db, connection.org_id) }
  if (!mayInstall(release, connection, org)) return org
  await requestPreflight(db, release.digest, connection.id)
  return { ...org, checks: await readPreflight(db, release.digest, connection.id) }
}

async function showInstall(db: Queryable, id: string, session: Session, returning: boolean, publicUrl: URL): Promise<Answer> {
  if (session.state !== 'signed-in') {
    return { status: session.state === 'pending' ? 200 : 401, view: signInPage(`/installs/${id}`, session, returning), data: { error: 'Sign in to see this install' } }
  }
  const { connection } = session
  if (!connection.administers) return notAdmin(`/installs/${id}`, connection)
  const install = await findInstall(db, id, connection.org_id)
  const release = install && await findRelease(db, install.release_digest, connection)
  if (!release) return noInstall(id, connection)
  const [steps, logs] = [stepsOf(release, install, await readEvents(db, id)), await readStepLogs(db, id)]
  const shareUrl = install.share_id ? new URL(`/shared/${install.share_id}`, publicUrl).href : undefined
  return {
    status: 200, view: installPage(release, install, steps, { connection, logs, shareUrl }),
    data: { ...describeInstall(release, install), steps: steps.map(step => ({ ...step, log: logs.get(step.path) })), share_url: shareUrl },
  }
}

async function showShared(db: Queryable, shareId: string): Promise<Answer> {
  const install = await findShared(db, shareId)
  const release = install && await findRelease(db, install.release_digest, undefined)
  if (!release) return notFound
  const steps = stepsOf(release, install, await readEvents(db, install.id))
  return { status: 200, view: installPage(release, install, steps), data: { ...describeInstall(release, install), steps } }
}

const describeInstall = ({ title, version }: OfferedRelease, { id, release_digest: release, status, message, cancel_requested }: InstallRow) =>
  ({ id, release, title, version, status, message, cancel_requested })

/** Every change. Browsers name the page a form came from, and only this site's own pages may ask. */
async function change(site: Site, request: IncomingMessage, path: string, token: string | undefined): Promise<Answer> {
  const { db } = site
  if (request.headers.origin !== site.publicUrl.origin) {
    return failure(403, 'This did not work', 'Your browser did not show that the request came from this site. Open the link that the publisher sent you, and try again.')
  }
  const form = await readForm(request)
  const visitor = () => networkOf(db, visitorAddress(request, site.addressHeader))
  if (path === '/sign-in') return signIn(site, form, token, visitor)
  if (path === '/sign-out') return signOut(db, form, token)
  const [, digest, onRelease] = path.match(releaseRoute) ?? []
  const [, install, onInstall] = path.match(installRoute) ?? []
  if (!onRelease && !onInstall) return notFound
  if (onRelease === 'scratch-org') return makeOrg(db, digest!, form, token, visitor)
  const session = await sessionOf(db, token)
  const page = path.slice(0, path.lastIndexOf('/'))
  // The page the form is on says that the session ended.
  if (session.state !== 'signed-in') return { redirect: page }
  const { connection } = session
  if (!connection.administers) return notAdmin(page, connection)
  if (install) return changeInstall(db, install, onInstall!, connection)
  const release = await findRelease(db, digest!, connection)
  if (!release?.allowed) return notFound
  if (onRelease === 'install') return start(db, release, connection, form)
  if (!await countAttempt(db, 'check', connection.org_id)) return tooMany.check!
  await requestPreflight(db, release.digest, connection.id, { again: true })
  return { redirect: releasePath(release.digest) }
}

/** The page of this site that a form asks to go back to. */
function returnTo(form: URLSearchParams): string | undefined {
  const path = form.get('return_to') ?? ''
  const [, , action] = path.match(releaseRoute) ?? path.match(installRoute) ?? []
  return !action && [productRoute, releaseRoute, installRoute].some(route => route.test(path)) ? path : undefined
}

async function signIn({ db, app }: Site, form: URLSearchParams, token: string | undefined, visitor: () => Promise<string>): Promise<Answer> {
  const path = returnTo(form)
  if (!path) return notFound
  const kind = form.get('login')
  const login = kind === 'my-domain' ? myDomain(form.get('domain') ?? '') : kind === 'sandbox' ? 'sandbox' : 'production'
  if (!login) return badDomain
  if (!await countAttempt(db, 'sign-in', await visitor())) return tooMany['sign-in']!
  if (token) await endSession(db, token)
  const started = await startSignIn(db, app, login, path)
  return { redirect: started.url, cookie: setCookie(started.token) }
}

async function signOut(db: Database, form: URLSearchParams, token: string | undefined): Promise<Answer> {
  const path = returnTo(form)
  if (!path) return notFound
  if (token) await endSession(db, token)
  return { redirect: path, cookie: setCookie('', '; Max-Age=0') }
}

/** Have an org made for a visitor. The browser is signed in to it once it is ready. */
async function makeOrg(db: Database, digest: string, form: URLSearchParams, token: string | undefined, visitor: () => Promise<string>): Promise<Answer> {
  const release = await findRelease(db, digest, undefined)
  if (!release || release.scratch_days === null) return notFound
  const email = z.email().safeParse(form.get('email')?.trim())
  if (!email.success) return badEmail
  const terms = scratchOrgTerms((await readSite(db)).scratch_org_agreement, release.agreement)
  // The agreement changed since the visitor opened the page, which now shows the new one.
  if (terms && form.get('agreed') !== hash(terms)) return { redirect: releasePath(digest) }
  if (!await countAttempt(db, 'scratch-org', await visitor())) return tooMany['scratch-org']!
  const requested = await requestScratchOrg(db, digest, email.data, terms, installsItself(release))
  if (!requested) return notFound
  if (token) await endSession(db, token)
  return { redirect: releasePath(digest), cookie: setCookie(requested.token) }
}

async function start(db: Database, { digest, steps }: OfferedRelease, connection: SignedIn, form: URLSearchParams): Promise<Answer> {
  const chosen = form.getAll('step')
  const findings = (await readPreflight(db, digest, connection.id))?.findings ?? []
  const leftOut = steps.filter(step => isOptional(step, findings) && !chosen.includes(step.path)).map(step => step.path)
  const install = await requestInstall(db, digest, connection,
    { check: form.get('check') ?? '', warned: form.has('warned'), agreed: form.get('agreed') ?? undefined, leftOut })
  // Without one, the release page shows what stands in the way, or runs the checks again.
  return { redirect: install ? `/installs/${install}` : releasePath(digest) }
}

async function changeInstall(db: Database, id: string, action: string, connection: SignedIn): Promise<Answer> {
  const install = await findInstall(db, id, connection.org_id)
  if (!install) return noInstall(id, connection)
  if (action === 'cancel') await cancelInstall(db, id)
  else if (action === 'continue') await continueInstall(db, install, connection)
  else await shareInstall(db, id, action === 'share')
  return { redirect: `/installs/${id}` }
}
