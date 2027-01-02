import type { DependencyReport, Link, Vertex } from '../grounding/report.js'
import type { Connection, drawMap, viewport } from './dependency-map.js'
import type { directory } from './dependency-directory.js'

export function connections(edges: Link[], nodes: Map<string, Vertex>, focus: string, kind: string, status: string) {
  const grouped = new Map<string, Connection>()
  for (const edge of edges) {
    if (kind && kind !== edge.kind || status && status !== edge.resolution) continue
    const incoming = edge.from !== focus
    if (incoming && edge.to !== focus && !edge.candidates?.includes(focus)) continue
    const id = incoming ? edge.from : edge.to
    const key = JSON.stringify([incoming, id, edge.resolution, edge.to ? undefined : edge.reference])
    const group = grouped.get(key) ?? { incoming, node: id ? nodes.get(id) : undefined, edges: [] }
    group.edges.push(edge)
    grouped.set(key, group)
  }
  return [...grouped.values()]
}

/** Runs inside the offline report. All component names and paths are text, never markup. */
export function explore(report: DependencyReport, draw: typeof drawMap, controls: typeof viewport,
  group: typeof connections, browse: typeof directory) {
  const byId = (id: string) => document.getElementById(id)!
  const svg = document.querySelector<SVGSVGElement>('#map')!
  const canvas = document.querySelector<SVGGElement>('#canvas')!
  const fit = controls(svg, canvas)
  const nodes = new Map(report.nodes.map(node => [node.id, node]))
  const seed = nodes.get(report.seeds[0]!) ?? report.nodes[0]
  const kind = document.querySelector<HTMLSelectElement>('#kind')!
  const status = document.querySelector<HTMLSelectElement>('#resolution')!
  const info = byId('info')
  const compact = matchMedia('(max-width:680px)')
  let focus: Vertex
  let page = 0
  function append(tag: string, parent: HTMLElement, text: string) {
    const el = document.createElement(tag)
    el.textContent = text
    parent.append(el)
    return el
  }
  function button(parent: HTMLElement, text: string, action: () => void) {
    const el = append('button', parent, text)
    el.onclick = action
    return el
  }
  function select(node: Vertex) {
    focus = node
    page = 0
    render()
    svg.setAttribute('aria-label', 'Dependencies of ' + node.name)
    svg.focus({ preventScroll: true })
  }
  function details(node: Vertex) {
    append('small', info, node.type + ' · ' + node.package)
    append('h2', info, node.name)
    if (node !== focus) button(info, 'Explore component →', () => select(node))
    if (report.plan) {
      const labels: string[] = []
      for (const key of ['move', 'shared', 'external', 'consumers', 'access', 'ui'] as const) {
        if (report.plan[key].includes(node.id)) labels.push(categories[key])
      }
      if (labels.length) append('p', info, 'Extraction plan · ' + labels.join(', '))
    }
    if (node === focus) {
      for (const path of node.paths.slice(0, 5)) append('code', info, path)
      if (node.paths.length > 5) append('p', info, 'Showing 5 of ' + node.paths.length + ' files.')
    }
  }
  function evidence(edges: Link[], start: number) {
    const list = byId('lines')
    list.replaceChildren()
    for (const edge of edges.slice(start, start + 25)) {
      const row = append('article', list, '')
      append('small', row, [edge.kind, edge.role, edge.resolution].filter(Boolean).join(' · '))
      append('strong', row, edge.reference)
      if (edge.relationshipPath) append('p', row, 'Via ' + edge.relationshipPath)
      append('code', row, edge.path + ':' + edge.line)
      const candidates = edge.candidates ?? []
      for (const id of candidates.slice(0, 5)) {
        const node = nodes.get(id)
        append('p', row, 'Candidate · ' + (node ? node.name + ' in ' + node.package : id))
      }
      if (candidates.length > 5) append('p', row, 'Showing 5 of ' + candidates.length + ' candidates.')
    }
    if (start + 25 < edges.length) button(list, 'Next 25 references', () => evidence(edges, start + 25))
    if (start) button(list, 'Previous references', () => evidence(edges, start - 25))
    if (start || edges.length > 25) info.scrollTop = 0
  }
  function inspect(group?: Connection, hasMatches = true) {
    info.replaceChildren()
    if (!group) {
      details(focus)
      if (hasMatches) append('p', info, 'Select a connected component to inspect its references and line numbers.')
      return
    }
    const edge = group.edges[0]!
    const direction = group.incoming ? 'Uses ' : 'Used by '
    append('p', info, edge.resolution === 'resolved' ? direction + focus.name
      : group.incoming ? 'May use ' + focus.name : 'Reference from ' + focus.name)
    if (group.node) details(group.node)
    else append('h2', info, edge.reference)
    append('h3', info, 'Source references · ' + group.edges.length)
    append('div', info, '').id = 'lines'
    evidence(group.edges, 0)
    info.scrollTop = 0
  }
  function render() {
    const all = group(report.edges, nodes, focus.id, kind.value, status.value)
    const incoming = all.filter(group => group.incoming)
    const outgoing = all.filter(group => !group.incoming)
    const limit = compact.matches ? 2 : 5
    const combined = !compact.matches && incoming.length <= limit && outgoing.length <= limit
    const visible = combined ? all : all.slice(page * limit, (page + 1) * limit)
    const pages = combined ? 1 : Math.max(1, Math.ceil(all.length / limit))
    byId('previous').toggleAttribute('disabled', !page)
    byId('next').toggleAttribute('disabled', page + 1 >= pages)
    byId('page').textContent = pages === 1 ? all.length ? 'All matching connections' : 'No matching connections in this report'
      : 'Page ' + (page + 1) + ' of ' + pages + ' · ' + all.length + ' connections'
    byId('incoming').textContent = 'Used by · ' + incoming.length
    byId('outgoing').textContent = 'Uses · ' + outgoing.length
    draw(canvas, focus, visible, inspect, compact.matches)
    fit()
    inspect(undefined, all.length > 0)
  }
  byId('counts').textContent = 'Components · ' + report.nodes.length + '   References · ' + report.edges.length
  byId('partial').hidden = !report.truncated
  if (!seed) {
    byId('page').textContent = 'No components in this report.'
    document.querySelectorAll('button,select').forEach(el => el.setAttribute('disabled', ''))
    return
  }
  for (const value of [...new Set(report.edges.map(edge => edge.kind))].sort()) kind.add(new Option(value, value))
  compact.onchange = kind.onchange = status.onchange = () => { page = 0; render() }
  byId('previous').onclick = () => { page--; render() }
  byId('next').onclick = () => { page++; render() }
  byId('reset').onclick = () => { kind.value = status.value = ''; select(seed) }
  const categories = browse(nodes, report.plan, select)
  select(seed)
}
