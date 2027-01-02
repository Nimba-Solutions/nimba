import { createHash } from 'node:crypto'
import { orgLabel, type DependencyReport, type OrgComponent } from '../grounding/report.js'
import { connections, explore } from './dependency-explorer.js'
import { directory } from './dependency-directory.js'
import { drawMap, viewport } from './dependency-map.js'
import { styles } from './dependency-style.js'

/** Embed inert JSON separately so every report executes the same fixed, hashed script. */
export function dependencyView(result: DependencyReport): string {
  const data = JSON.stringify(result, (key, value) => key === 'manifest' ? undefined : value).replaceAll('<', '\\u003c')
  const modules = [drawMap, viewport, connections, directory]
  const script = 'const report = JSON.parse(document.getElementById("data").textContent);(' +
    explore + ')(report,' + modules.join(',') + ');(' + inspection + ')(report,' + orgLabel + ')'
  const hash = createHash('sha256').update(script.replace(/\r\n?/g, '\n')).digest('base64')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'">
<title>Salesforce dependencies · Nimba</title>
<style>${styles}</style>
</head>
<body>
<header>
  <svg width="34" height="34" viewBox="0 0 36 36" aria-hidden="true">
    <path fill="#62d9cc" d="M2 11 18 2l16 9-16 9z"/>
    <path stroke="#9dcfff" fill="none" stroke-width="3" d="m3 18 15 8 15-8M3 25l15 8 15-8"/>
  </svg>
  <b>Nimba</b><h1>Salesforce dependencies</h1><span id="counts"></span>
</header>
<noscript>Enable JavaScript to explore the dependencies in this file.</noscript>
<div id="partial" hidden>Partial report. Some components or references are missing.</div>
<nav aria-label="Component and reference filters">
  <button id="find">Find component <kbd>/</kbd></button>
  <button id="plan" hidden>Extraction plan</button>
  <button id="coverage" hidden>Scan details</button>
  <select id="kind" aria-label="Reference kind"><option value="">All kinds</option></select>
  <select id="resolution" aria-label="Resolution">
    <option value="">All resolutions</option>
    <option value="resolved">Resolved</option>
    <option value="ambiguous">Ambiguous</option>
    <option value="unresolved">Unresolved</option>
    <option value="dynamic">Dynamic</option>
  </select>
  <button id="reset">Reset</button>
</nav>
<main>
  <section aria-label="Dependency map">
    <div class="legend"><strong id="incoming"></strong><span>→</span><strong id="outgoing"></strong></div>
    <svg id="map" tabindex="0" role="group" aria-describedby="help">
      <defs><marker id="arrow" orient="auto" refX="4" refY="3" markerWidth="6" markerHeight="6">
        <path d="M0 0 6 3 0 6z" fill="#5081aa"/>
      </marker></defs>
      <g id="canvas"></g>
    </svg>
    <div class="bar">
      <button id="previous" aria-label="Previous connections">‹</button>
      <span id="page" aria-live="polite"></span>
      <button id="next" aria-label="Next connections">›</button>
      <div class="zoom">
        <button id="minus" aria-label="Zoom out">−</button>
        <button id="fit" aria-label="Fit map">Fit</button>
        <button id="plus" aria-label="Zoom in">+</button>
      </div>
    </div>
  </section>
  <aside id="info" aria-label="Component details" aria-live="polite"></aside>
</main>
<footer id="help">Drag or use arrow keys to pan. Scroll or press + and − to zoom. Press 0 to fit the map.</footer>
<dialog aria-labelledby="search-title">
  <div><h2 id="search-title">Find component</h2><button id="close" aria-label="Close search">×</button></div>
  <div id="categories" hidden></div>
  <input type="search" aria-label="Component name, type or package">
  <div class="range">
    <p id="matches" aria-live="polite"></p>
    <div id="paging"><button id="back">Previous</button> <button id="more">Next</button></div>
  </div>
  <div id="results"></div>
</dialog>
<dialog id="scan" aria-labelledby="scan-title">
  <div><h2 id="scan-title">Scan details</h2><button id="dismiss" aria-label="Close scan details">×</button></div>
</dialog>
<script type="application/json" id="data">${data}</script>
<script>${script}</script>
</body>
</html>`
}

function inspection({ coverage, comparison, bulk, plan }: DependencyReport, orgLabel: (component: OrgComponent) => string) {
  if (!coverage && !comparison && !bulk) return
  const scan = document.querySelector<HTMLDialogElement>('#scan')!
  function text(parent: HTMLElement, tag: string, content: string) {
    const el = document.createElement(tag)
    el.textContent = content
    parent.append(el)
    return el
  }
  const launch = document.getElementById('coverage')!
  launch.hidden = false
  launch.onclick = () => scan.showModal()
  document.getElementById('dismiss')!.onclick = () => scan.close()
  if (coverage) {
    text(scan, 'p', coverage.files + ' files · ' + coverage.components + ' indexed components')
    for (const [suffix, count] of Object.entries(coverage.unsupported)) text(scan, 'p', 'Unsupported · ' + suffix + ' × ' + count)
    if (coverage.skipped) text(scan, 'p', 'File safety exclusions · ' + coverage.skipped)
    for (const path of coverage.fallback) text(scan, 'code', 'Partial parse · ' + path)
  }
  if (bulk) {
    launch.textContent = 'Bulk export'
    text(scan, 'h3', 'Matching references · ' + bulk.references.length)
    for (const warning of bulk.warnings) text(scan, 'p', warning)
    for (const { from, to } of bulk.references) text(scan, 'p', orgLabel(from) + ' → ' + orgLabel(to))
  }
  if (comparison) {
    launch.textContent = 'Org comparison'
    for (const state of ['not-visible', 'unknown', 'present']) {
      const items = plan?.prerequisites?.filter(item => item.state === state)
      if (!items?.length) continue
      const section = text(scan, 'details', '')
      text(section, 'summary', 'Destination · ' + state.replace('-', ' ') + ' · ' + items.length)
      for (const item of items) {
        const row = text(section, 'article', '')
        text(row, 'strong', item.type + ' ' + item.name)
        text(row, 'p', item.path + ':' + item.line)
        if (item.action) text(row, 'p', item.action)
      }
    }
    text(scan, 'h3', 'Starting components checked · ' + comparison.checked.length)
    for (const warning of comparison.warnings) text(scan, 'p', warning)
    for (const [title, group] of [['Org only', comparison.orgOnly], ['Local only', comparison.sourceOnly],
      ['Both', comparison.matched], ['Inactive Flow versions', comparison.inactive]] as const) {
      const section = text(scan, 'details', '')
      text(section, 'summary', title + ' · ' + group.length)
      for (const { from, to } of group) {
        const row = text(section, 'article', '')
        text(row, 'strong', orgLabel(from))
        text(row, 'p', '→ ' + orgLabel(to))
      }
    }
  }
}
