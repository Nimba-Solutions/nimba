import type { Category, Look, OfferedPlan, OfferedVersion, Product } from './catalog.js'
import { html, markdown, picture, type Html, type View } from './html.js'
import type { Session, SignedIn } from './sessions.js'
import type { SiteProfile } from './site.js'

export const productPath = (slug: string, version?: string) => `/products/${slug}${version === undefined ? '' : `/${encodeURIComponent(version)}`}`
const seeVersion = (slug: string, version: string) => html`<a href="${productPath(slug, version)}">See version ${version}</a>`

/** A product's icon, or its first letter on its color. The color is an attribute, because the page allows no inline styles. */
const mark = ({ title, icon, color }: Look) => icon ? html`<img class="mark" src="${picture(icon)}" alt="">`
  : html`<svg class="mark" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="8"${color && html` fill="${color}"`}/>
<text x="24" y="32" text-anchor="middle"${color && html` fill="${isLight(color) ? '#1d2129' : '#fff'}"`}>${title.trim()[0]?.toUpperCase()}</text></svg>`

function isLight(color: string): boolean {
  const [red, green, blue] = [1, 3, 5].map(start => (parseInt(color.slice(start, start + 2), 16) / 255) ** 2.2) as [number, number, number]
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 0.18
}

export function catalogPage(site: SiteProfile, categories: Category[]): View {
  return {
    title: 'Products', body: html`
${markdown(site.welcome)}
${categories.length === 0 && html`<p>No products are listed here. If a publisher sent you a link, open it.</p>`}
${categories.map(({ title, description, products }) => html`
${(title ?? (categories.length > 1 && 'More products')) && html`<h2>${title ?? 'More products'}</h2>`}
${markdown(description)}
<ul class="products">${products.map(product => html`<li><a href="${productPath(product.slug)}">${mark(product)}<span><strong>${product.title}</strong>
${product.summary && html`<span>${product.summary}</span>`}</span></a></li>`)}</ul>`)}`,
  }
}

const beta = html`<span class="tag">Beta</span>`

/** A product, with the ways to install one version of it. Without `shown` no finished version is available. */
export function productPage(product: Product, shown: OfferedVersion | undefined, plans: OfferedPlan[]): View {
  const { slug, title, description, image, latest, versions } = product
  const others = versions.filter(({ version, listed }) => listed && version !== shown?.version)
  const older = shown && latest !== null && shown.version !== latest
    && versions.findIndex(({ version }) => version === latest) < versions.findIndex(({ version }) => version === shown.version)
  const [main, ...rest] = plans
  return {
    title, body: html`
<div class="about">${mark(product)}<div>${markdown(description)}</div></div>
${image && html`<img class="picture" src="${picture(image)}" alt="">`}
${shown ? html`<h2>Version ${shown.version} ${shown.beta && beta}</h2>
${older && html`<p class="notice">Version ${latest} is newer. ${seeVersion(slug, latest)}</p>`}
${shown.description && html`<p class="text">${shown.description}</p>`}
${main ? html`<p><a class="primary" href="/releases/${main.digest}">${main.title === 'Install' ? `Install version ${shown.version}` : main.title}</a></p>`
    : html`<p>This version cannot be installed from this page. Use the link that the publisher sent you.</p>`}
${rest.length > 0 && html`<h3>Other ways to install it</h3>
<ul>${rest.map(plan => html`<li><a href="/releases/${plan.digest}">${plan.title}</a></li>`)}</ul>`}` : html`<p>${others.length ? 'Only beta versions are available so far.' : 'No version is available yet.'}</p>`}
${others.length > 0 && html`<h2>${shown ? 'Other versions' : 'Beta versions'}</h2>
<ul>${others.map(({ version, beta: isBeta }) => html`<li><a href="${productPath(slug, version)}">${version}</a> ${isBeta && beta}</li>`)}</ul>`}`,
  }
}

/** What a visitor sees of a restricted product or plan until they sign in to an org that is on its list. */
export function restricted(path: string, session: Session, returning: boolean, instructions: string | null): Html {
  return html`${instructions ? markdown(instructions) : session.state !== 'signed-in' && html`<p>Only certain orgs can install this.</p>`}
<section id="account" data-live>${session.state === 'signed-in'
    ? html`${signedIn(path, session.connection)}<p class="problem">This org is not on the list of orgs that can install this.</p>`
    : signIn(path, session, returning, html`<h2>Sign in to your org</h2><p>Sign in to see whether your org can install this.</p>`)}</section>`
}

export const restrictedProductPage = (product: Product, path: string, session: Session, returning: boolean): View =>
  ({ title: product.title, body: restricted(path, session, returning, product.instructions) })

export const signedIn = (path: string, { username, org_name: name, org_kind: kind }: SignedIn) => html`
<div class="account"><p>Signed in as ${username}, in the ${kind} org ${name}.</p>
<form method="post" action="/sign-out"><input type="hidden" name="return_to" value="${path}"><button>Sign out</button></form></div>`

/** What an install page shows a browser that is not signed in. It says nothing about the install. */
export const signInPage = (path: string, session: Session, returning: boolean): View => ({
  title: 'Sign in to see this install', body: html`
<section id="account" data-live>${signIn(path, session, returning, html`
<p>Sign in to the org that the install is for. You need the Modify All Data permission.</p>`)}</section>`,
})

/** `intro` stands above the form, and not above the wait after it. */
export function signIn(returnTo: string, session: Session, returning: boolean, intro: Html): Html {
  if (session.state === 'pending') {
    return html`<p role="status" data-poll>Finishing the sign-in.</p><noscript><p>Reload this page in a few seconds.</p></noscript>`
  }
  if (session.state === 'creating') {
    return html`<p role="status" data-poll>Salesforce is creating your org. This takes a few minutes.</p><noscript><p>Reload this page in a few minutes.</p></noscript>`
  }
  return html`${intro}
${session.state === 'refused' && html`<p class="problem" role="alert">${session.message}</p>
${session.app_url && html`<p><a href="${session.app_url}" target="_blank" rel="noopener">Install the sign-in app</a></p>`}`}
${session.state === 'none' && returning && html`<p class="problem" role="alert">Your session ended. An install in progress continues without it.</p>`}
<form method="post" action="/sign-in">
<input type="hidden" name="return_to" value="${returnTo}">
<fieldset><legend>Kind of org</legend>
<label><input type="radio" name="login" value="production" checked> Production or Developer Edition</label>
<label><input type="radio" name="login" value="sandbox"> Sandbox or scratch org</label>
<label><input type="radio" name="login" value="my-domain"> An org with its own login page, such as for single sign-on</label>
<label>My Domain address, or any address copied from your org <input type="text" name="domain" placeholder="acme.my.salesforce.com" autocapitalize="none" spellcheck="false"></label>
</fieldset>
<button class="primary">Sign in with Salesforce</button>
</form>`
}

/** `account` lets a visitor sign out of the org that the problem is about. */
export const problemPage = (title: string, message: string, account?: Html): View => ({ title, body: html`${account}<p>${message}</p>` })
