import type { SiteProfile } from './site.js'

/** Markup that is safe to send. Only `html` makes it. */
export class Html {
  constructor(readonly text: string) {}
}
type Value = Html | string | number | false | null | undefined | readonly Value[]

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** A template that escapes every value, except markup made by another `html`. */
export const html = (strings: TemplateStringsArray, ...values: Value[]) => new Html(String.raw({ raw: strings }, ...values.map(render)))

function render(value: Value): string {
  if (value === undefined || value === null || value === false) return ''
  if (value instanceof Html) return value.text
  if (typeof value === 'string' || typeof value === 'number') return String(value).replace(/[&<>"']/g, character => entities[character]!)
  return value.map(render).join('')
}

/** A page before the site's frame is around it. */
export type View = { title: string; body: Html }

export const picture = (hash: string) => `/images/${hash}`

/** A whole page. The script refreshes each `data-live` region while one of them has `data-poll`. */
export const frame = (site: SiteProfile, { title, body }: View) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title} · ${site.name}</title>
${site.favicon && html`<link rel="icon" href="${picture(site.favicon)}">`}
<link rel="stylesheet" href="/style.css">
<script src="/app.js" defer></script>
</head>
<body>
<header><a href="/">${site.logo && html`<img src="${picture(site.logo)}" alt="">`}<span>${site.name}</span></a></header>
<main>
<h1>${title}</h1>
<p id="offline" class="problem" role="alert"></p>
${body}
</main>
${(site.copyright || site.company) && html`<footer>${site.copyright ? markdown(site.copyright) : html`<p>${site.company}</p>`}</footer>`}
</body>
</html>`

/**
 * What operators write: paragraphs, `##` headings, `-` and `1.` lists, bold, italics, code and links. Any other markup shows as it is typed.
 */
export function markdown(text: string | null | undefined): Html | undefined {
  if (!text) return undefined
  const blocks: { kind: string; lines: string[] }[] = []
  for (const line of text.split(/\r?\n/)) {
    const [, mark = '', content = ''] = /^\s*(#{1,6} |[-*] |\d+\. )?(.*)$/.exec(line)!
    const kind = mark.startsWith('#') ? 'heading' : /\d/.test(mark) ? 'numbers' : mark ? 'bullets' : content && 'text'
    const last = blocks.at(-1)
    if (last?.kind === kind && kind !== 'heading') last.lines.push(content)
    else blocks.push({ kind, lines: [content] })
  }
  return html`${blocks.map(({ kind, lines }) => {
    const items = () => lines.map(line => html`<li>${inline(line)}</li>`)
    if (kind === 'heading') return html`<h3>${inline(lines[0]!)}</h3>`
    if (kind === 'bullets') return html`<ul>${items()}</ul>`
    if (kind === 'numbers') return html`<ol>${items()}</ol>`
    return kind && html`<p>${inline(lines.join('\n'))}</p>`
  })}`
}

const spans = /`([^`]+)`|\*\*(.+?)\*\*|\*(\S(?:[^*]*\S)?)\*|\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g

function inline(text: string): Html {
  const parts: Value[] = []
  let end = 0
  for (const match of text.matchAll(spans)) {
    const [all, code, bold, italic, label, href] = match
    parts.push(text.slice(end, match.index),
      code ? html`<code>${code}</code>` : bold ? html`<strong>${inline(bold)}</strong>` : italic ? html`<em>${inline(italic)}</em>` : html`<a href="${href}">${label}</a>`)
    end = match.index + all.length
  }
  return html`${parts}${text.slice(end)}`
}
