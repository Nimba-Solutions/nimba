import { createHash } from 'node:crypto'
import type { DependencyReport } from '../grounding/report.js'
import { connections, explore } from './dependency-explorer.js'
import { directory } from './dependency-directory.js'
import { drawMap, viewport } from './dependency-map.js'
import { styles } from './dependency-style.js'

/** Embed inert JSON separately so every report executes the same fixed, hashed script. */
export function dependencyView(result: DependencyReport): string {
  const data = JSON.stringify(result, (key, value) => key === 'manifest' ? undefined : value).replaceAll('<', '\\u003c')
  const modules = [drawMap, viewport, connections, directory]
  const script = '(' + explore + ')(JSON.parse(document.getElementById("data").textContent),' + modules.join(',') + ')'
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
<script type="application/json" id="data">${data}</script>
<script>${script}</script>
</body>
</html>`
}
