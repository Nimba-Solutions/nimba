import { covers } from '../src/publisher/log.js'
import type { Finding } from '../src/publisher/preflight.js'
import type { OfferedRelease, OfferedStep } from './catalog.js'
import { html, markdown, type Html, type View } from './html.js'
import type { InstallRow } from './installs.js'
import { productPath, restricted, signedIn, signIn } from './pages.js'
import type { Preflight } from './preflights.js'
import { scratchOrgTerms } from './scratch-orgs.js'
import { sha256, type Session, type SignedIn } from './sessions.js'

/** What this release has to do with the org of the admin. `checks` is missing until the publisher's checks have been asked for. */
export type OrgView = { last?: InstallRow; busy?: InstallRow; checks?: Preflight }

export const releasePath = (digest: string) => `/releases/${digest}`
export const hash = (text: string) => sha256(text).toString('hex')

export const releaseTitle = ({ title, version, plan_title: plan }: OfferedRelease) => plan === 'Install' ? `Install ${title} ${version}` : `${title} ${version}: ${plan}`

/** Rounded, because it is only what earlier installs took. */
export const duration = (seconds: number) => seconds < 90 ? 'a minute' : seconds < 5400 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds / 3600)} hours`

export function releasePage(release: OfferedRelease, session: Session, returning: boolean, org: OrgView, siteTerms: string | null): View {
  const path = releasePath(release.digest)
  const findings = org.checks?.findings ?? undefined
  const { newer, product } = release
  const about = html`
<p><a href="${productPath(product)}">About ${release.title}</a></p>
${release.beta && html`<p class="notice">This version is a beta.</p>`}
${newer && html`<p class="notice">Version ${newer} is newer. <a href="${productPath(product, newer)}">See version ${newer}</a></p>`}`
  if (!release.allowed) return { title: releaseTitle(release), body: html`${about}${restricted(path, session, returning, release.instructions)}` }

  const offer = session.state === 'signed-in' && mayInstall(release, session.connection, org) && findings !== undefined && !findings.some(({ action }) => action === 'error')
  const makesOrgs = release.scratch_days !== null && session.state !== 'signed-in' && session.state !== 'pending' && session.state !== 'creating'
  const notCreated = session.state === 'not-created' && html`<p class="problem" role="alert">${session.message}</p>`
  return {
    title: releaseTitle(release), body: html`${about}
${markdown(release.preflight_message)}
${release.usual_seconds && html`<p>The install usually takes about ${duration(release.usual_seconds)}.</p>`}
<section id="account" data-live>${session.state === 'signed-in'
    ? account(release, session.connection, org, offer)
    : release.org_kinds.length > 0 || session.state === 'creating' ? signIn(path, session, returning, html`
<h2>Sign in to your org</h2>
<p>You need the Modify All Data permission. After you sign in, this page checks your org. Nothing changes in the org until you select Install.</p>`)
      : release.scratch_days === null && html`<p>${makesNoOrg}</p>`}
${makesOrgs ? scratchOrgForm(release, siteTerms, notCreated) : notCreated}</section>
<h2>Steps</h2>
<ol id="steps" class="rows offer" data-live>${release.steps.map(step => stepRow(step, offer, findings ?? []))}</ol>
<section id="action" data-live>${offer && installForm(release, org.checks!.id, findings, org.last !== undefined)}</section>`,
  }
}

/** Whether this admin can start a new install, if the publisher's checks allow it. */
export const mayInstall = (release: OfferedRelease, { administers }: SignedIn, org: OrgView) =>
  administers && release.suits && !otherRelease(release, org) && (!org.last || org.last.status === 'done')

const otherRelease = (release: OfferedRelease, { busy }: OrgView) => busy !== undefined && busy.release_digest !== release.digest

const found = (findings: Finding[], step: string, ...actions: Finding['action'][]) => findings.find(({ action, path }) => actions.includes(action) && covers(path, step))

/** Whether the admin can leave a step out: the publisher says so, or a check did in this org. The worker decides it again. */
export const isOptional = ({ path, status }: OfferedStep, findings: Finding[]) =>
  !found(findings, path, 'skip', 'hide') && (status !== 'required' || found(findings, path, 'optional') !== undefined)

const kinds = { metadata: 'Metadata', onetime: 'Apex that runs once', managed: 'Package', data: 'Records', other: undefined }

/** The checkboxes belong to the Install form further down the page. */
function stepRow(step: OfferedStep, offer: boolean, findings: Finding[]): Html | undefined {
  const { path, name, description, status, kind = 'other' } = step
  if (found(findings, path, 'hide')) return undefined
  const [skipped, optional] = [found(findings, path, 'skip'), isOptional(step, findings)]
  const notes = [kinds[kind], optional && (status === 'recommended' ? 'Recommended' : 'Optional')].filter(Boolean).join(' · ')
  return html`<li${skipped && html` data-state="Skipped"`}>${optional && offer
    ? html`<label><input type="checkbox" name="step" value="${path}" form="install"${status !== 'optional' && html` checked`}> ${name}</label>` : name}
${notes && html` <span class="note">${notes}</span>`}
${description && html`<p>${description}</p>`}
${optional && html`<p>${found(findings, path, 'optional')?.message}</p>`}
${skipped && html`<p><span class="state">Skipped:</span> ${skipped.message}</p>`}</li>`
}

function installForm({ digest, agreement }: OfferedRelease, check: string, findings: Finding[], again: boolean): Html {
  return html`
<form id="install" method="post" action="${releasePath(digest)}/install">
<input type="hidden" name="check" value="${check}">
${agreement && html`<h2>Agreement</h2>
${terms(agreement)}
<label><input type="checkbox" name="agreed" value="${hash(agreement)}" required> I accept this agreement.</label>`}
${findings.some(({ action }) => action === 'warn') && html`
<label><input type="checkbox" name="warned" value="yes" required> I have read the warnings under Checks.</label>`}
<button class="primary">${again ? 'Install again' : 'Install'}</button></form>`
}

const terms = (text: string) => html`<div class="terms" tabindex="0" role="region" aria-label="Agreement">${markdown(text)}</div>`

/** In an org that this site makes, a release without a choice to offer starts to install once its checks pass. */
export const installsItself = ({ steps }: OfferedRelease) => steps.every(({ status }) => status === 'required')

function scratchOrgForm(release: OfferedRelease, siteTerms: string | null, problem: Html | false): Html {
  const { digest, title, scratch_days: days, agreement, org_kinds: kinds } = release
  const text = scratchOrgTerms(siteTerms, agreement)
  return html`
<h2>${kinds.length > 0 ? 'Or try it in a new org' : 'Try it in a new org'}</h2>
${problem}
<p>This site creates an org for you${installsItself(release) && ` and installs ${title} in it`}. Salesforce sends the org's login to your email address, and deletes the org after ${days === 1 ? 'one day' : `${days} days`}.</p>
<form method="post" action="${releasePath(digest)}/scratch-org">
<label class="field">Email address <input type="email" name="email" autocomplete="email" required></label>
${text && html`${terms(text)}
<label><input type="checkbox" name="agreed" value="${hash(text)}" required> I accept this agreement.</label>`}
<button${kinds.length === 0 && html` class="primary"`}>Create an org</button></form>`
}

function account(release: OfferedRelease, connection: SignedIn, org: OrgView, offer: boolean): Html {
  const { last, checks } = org
  const path = releasePath(release.digest)
  const able = mayInstall(release, connection, org)
  return html`${signedIn(path, connection)}
${connection.made_here && html`<p>Salesforce sent the login for this org to your email address.</p>`}
${connection.administers && last && lastInstall(last)}
${(able || !connection.administers || !release.suits || otherRelease(release, org)) && html`<h2>Checks</h2>
<ul class="rows">${checkRows(release, connection, org)}</ul>`}
${able && !checks?.findings && html`<p role="status" data-poll>Checking your org.</p><noscript><p>Reload this page in a few seconds.</p></noscript>`}
${able && checks?.findings && !offer && html`<form method="post" action="${path}/check"><button class="primary">Check again</button></form>`}`
}

function checkRows(release: OfferedRelease, { administers }: SignedIn, org: OrgView): Html[] {
  const { busy } = org
  const row = (state: string, text: string | Html) => html`<li data-state="${state}"><span class="state">${state}:</span> ${text}</li>`
  return [
    administers ? row('Passed', 'You have the Modify All Data permission.')
      : row('Failed', 'You need the Modify All Data permission. Ask someone who has it in this org to open this page.'),
    ...release.suits ? [] : [row('Failed', suitable(release))],
    otherRelease(release, org) ? row('Failed', busy?.status === 'waiting'
      ? html`Another install from this site is paused in this org.${administers && html` <a href="/installs/${busy.id}">See what to do</a>`}`
      : 'Another install from this site is in progress in this org. Reload this page when it has finished.')
      : row('Passed', 'No other install from this site is in progress in this org.'),
    ...(org.checks?.findings ?? []).filter(({ action }) => action === 'error' || action === 'warn')
      .map(({ action, message }) => row(action === 'error' ? 'Failed' : 'Warning', message)),
  ]
}

const makesNoOrg = 'This can be installed only in an org that this site creates, and this site cannot create one now. Tell the publisher who sent you the link.'

function suitable({ org_kinds: kinds, scratch_days: days }: OfferedRelease): string {
  if (kinds.length) return `This can be installed only in a ${new Intl.ListFormat('en', { type: 'disjunction' }).format(kinds)} org. Sign out, and sign in to another org.`
  return days === null ? makesNoOrg : 'This can be installed only in an org that this site creates. Sign out to create one.'
}

const lastInstalls = {
  active: ['This version is being installed in this org.', 'See the progress'],
  waiting: ['The install of this version is paused.', 'See what to do'],
  done: ['This version has been installed in this org.', 'See that install'],
  failed: ['The install of this version stopped before it finished.', 'See what went wrong'],
  cancelled: ['The install of this version was cancelled before it finished.', 'See that install'],
}

/** An install that is not finished is the one thing to go to. After a finished one, the page offers another. */
function lastInstall({ id, status }: InstallRow): Html {
  const [text, link] = lastInstalls[status]
  return status === 'done' ? html`<p>${text} <a href="/installs/${id}">${link}</a></p>`
    : html`<p>${text}</p><p><a class="primary" href="/installs/${id}">${link}</a></p>`
}
