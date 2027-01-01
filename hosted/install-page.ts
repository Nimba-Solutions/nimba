import { covers, stepState, type InstallEvent } from '../src/publisher/log.js'
import type { OfferedRelease, OfferedStep } from './catalog.js'
import { html, markdown, type Html, type View } from './html.js'
import type { InstallRow } from './installs.js'
import { signedIn } from './pages.js'
import { duration } from './release-page.js'
import type { SignedIn } from './sessions.js'

/** What only admins of the org see. Someone with a shared link sees the steps, and nothing about the org. */
export type Inside = { connection: SignedIn; logs: Map<string, string>; shareUrl?: string }

export type StepProgress = OfferedStep & { state: Progress }
type Progress = 'Not started' | 'Running' | 'Done' | 'Skipped' | 'Failed' | 'Stopped partway'

export const stepsOf = (release: OfferedRelease, install: InstallRow, events: InstallEvent[]): StepProgress[] =>
  release.steps.filter(({ path }) => !install.hidden.some(hidden => covers(hidden, path))).map(step => ({ ...step, state: progress(step.path, install, events) }))

function progress(path: string, { status, running }: InstallRow, events: InstallEvent[]): Progress {
  const state = stepState(events, path)
  if (state === 'done') return 'Done'
  if (state === 'skipped') return 'Skipped'
  // The install went on without it.
  if (state === 'failed') return 'Failed'
  const last = events.findLast(event => 'step' in event && event.step === path)
  if (last?.type === 'step-failed' && status !== 'waiting') return 'Failed'
  if (last && running) return 'Running'
  return state === 'interrupted' || state === 'stuck' ? 'Stopped partway' : 'Not started'
}

export function installPage(release: OfferedRelease, install: InstallRow, steps: StepProgress[], inside?: Inside): View {
  const { status } = install
  const planned = steps.filter(step => step.state !== 'Skipped')
  const done = planned.filter(step => step.state === 'Done').length
  const summary = {
    active: install.cancel_requested ? 'Cancelling.' : install.running ? 'Installing.' : done ? 'Waiting to continue.' : 'Waiting to start.',
    waiting: 'The install is paused.', done: 'Installed.', failed: 'The install stopped.', cancelled: 'Cancelled.',
  }[status]
  const unfinished = status === 'active' || status === 'waiting'
  return {
    title: `${release.title} ${release.version}`, body: html`
${inside && signedIn(`/installs/${install.id}`, inside.connection)}
<section id="summary" role="status" data-live>
<p class="summary"><span class="state"${unfinished && html` data-poll`}>${summary}</span> ${done} of ${planned.length} steps done.</p>
${planned.length > 0 && html`<progress value="${done}" max="${planned.length}" aria-label="Steps done"></progress>`}</section>
${unfinished && html`<noscript><p>Reload this page to see progress.</p></noscript>`}
<section id="next" data-live>${inside ? nextAction(release, install, steps, inside) : (status === 'failed' || status === 'waiting') && whatWentWrong(install)}</section>
<h2>Steps</h2>
<ol id="steps" class="rows progress" data-live>${steps.map(step => stepRow(step, inside?.logs.get(step.path)))}</ol>
${inside ? html`<section id="share">${sharing(install, inside.shareUrl)}</section>` : html`<dl class="facts"><dt>Install number</dt><dd>${install.id}</dd></dl>`}`,
  }
}

const stepRow = ({ path, name, state }: StepProgress, log: string | undefined) => html`<li data-state="${state}"><span>${name}</span> <span class="state">${state}</span>
${log && html`<details id="log-${path}"><summary>Log</summary><pre tabindex="0">${log}</pre></details>`}</li>`

const whatWentWrong = ({ message }: InstallRow) => html`<h2>What went wrong</h2>
<p class="problem">${message || 'The step failed.'}</p>`

const continueForm = (id: string) => html`<form method="post" action="/installs/${id}/continue"><button class="primary">Continue the install</button></form>`

function nextAction(release: OfferedRelease, install: InstallRow, steps: StepProgress[], { connection }: Inside): Html {
  const { title, usual_seconds: usual, post_install_message: afterwards, error_message: help } = release
  const { id, status } = install
  if (status === 'done') {
    return html`${steps.some(({ state }) => state === 'Failed') && html`<p>The install continued without the steps marked Failed. Ask the publisher of ${title} whether you need them.</p>`}
${markdown(afterwards)}
${connection.instance_url && html`<p><a class="primary" href="${connection.instance_url}">Open your org</a></p>`}`
  }
  if (status === 'cancelled') {
    return html`<p>The changes from finished steps stay in your org. If you continue, those steps do not run again.</p>${continueForm(id)}`
  }
  if (status === 'active') {
    return install.cancel_requested ? html`<p>The step in progress finishes first.</p>` : html`
<p>You can close this page without stopping the install.${usual && ` It usually takes about ${duration(usual)}.`}</p>
<form method="post" action="/installs/${id}/cancel"><button>Cancel the install</button></form>`
  }
  if (status === 'waiting') {
    return html`${whatWentWrong(install)}
<h2>What to do</h2>
<p>Send the message above and these details to the publisher of ${title}:</p>
<dl class="facts"><dt>Install number</dt><dd>${id}</dd><dt>Step</dt><dd>${steps.find(({ state }) => state === 'Stopped partway')?.path}</dd></dl>
${markdown(help)}
<p>You can close this page. The install continues on its own after the publisher has checked the step.</p>`
  }
  return html`${whatWentWrong(install)}
<p>If the message names something to fix in your org, fix it before you continue. Finished steps do not run again.</p>
${continueForm(id)}
<h2>If you need help</h2>
<p>Send the message above and this install number to the publisher of ${title}:</p>
<dl class="facts"><dt>Install number</dt><dd>${id}</dd></dl>
${markdown(help)}`
}

const sharing = ({ id }: InstallRow, shareUrl: string | undefined) => html`<h2>Share this install</h2>
${shareUrl ? html`<p>Anyone with this link can see the steps and any error message, but not your org's name or the logs:</p>
<p><a href="${shareUrl}">${shareUrl}</a></p>
<form method="post" action="/installs/${id}/unshare"><button>Stop sharing</button></form>`
    : html`<p>Make a link for someone outside your org, such as the publisher. It shows the steps and any error message, but not your org's name or the logs.</p>
<form method="post" action="/installs/${id}/share"><button>Make a link</button></form>`}`
