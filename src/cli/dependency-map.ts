import type { Link, Vertex } from '../grounding/report.js'

export type Connection = { node?: Vertex; incoming: boolean; edges: Link[] }

export function viewport(svg: SVGSVGElement, canvas: SVGGElement) {
  let x = 0, y = 0, scale = 1
  let drag: { x: number; y: number } | undefined
  const update = () => canvas.setAttribute('transform', 'translate(' + x + ' ' + y + ') scale(' + scale + ')')
  const zoom = (factor: number, px = svg.clientWidth / 2, py = svg.clientHeight / 2) => {
    const next = Math.max(.2, Math.min(3, factor * scale))
    x = px + (x - px) * next / scale
    y = py + (y - py) * next / scale
    scale = next
    update()
  }
  const fit = () => {
    const { width, height, x: left, y: top } = canvas.getBBox()
    scale = Math.max(.2, Math.min(1.3, (svg.clientWidth - 32) / (width || 1), (svg.clientHeight - 24) / (height || 1)))
    x = svg.clientWidth / 2 - (left + width / 2) * scale
    y = svg.clientHeight / 2 - (top + height / 2) * scale
    update()
  }
  document.getElementById('plus')!.onclick = () => zoom(1.25)
  document.getElementById('minus')!.onclick = () => zoom(.8)
  document.getElementById('fit')!.onclick = fit
  svg.onwheel = event => {
    event.preventDefault()
    const box = svg.getBoundingClientRect()
    zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - box.left, event.clientY - box.top)
  }
  svg.onpointerdown = event => {
    if (event.button || event.target !== svg) return
    svg.setPointerCapture(event.pointerId)
    drag = { x: event.clientX - x, y: event.clientY - y }
  }
  svg.onpointermove = event => {
    if (!drag) return
    x = event.clientX - drag.x
    y = event.clientY - drag.y
    update()
  }
  svg.onlostpointercapture = () => { drag = undefined }
  svg.onkeydown = event => {
    switch (event.key) {
      case 'ArrowLeft': x += 48; break
      case 'ArrowRight': x -= 48; break
      case 'ArrowDown': y -= 48; break
      case 'ArrowUp': y += 48; break
      case '+': case '=': zoom(1.25); break
      case '-': zoom(.8); break
      case '0': fit(); break
      default: return
    }
    event.preventDefault()
    update()
  }
  new ResizeObserver(fit).observe(svg)
  return fit
}

export function drawMap(canvas: SVGGElement, focus: Vertex, groups: Connection[], inspect: (link?: Connection) => void, compact: boolean) {
  canvas.replaceChildren()
  function element(tag: string, parent: SVGElement, attrs: Record<string, string | number>, text?: string) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
    if (text) node.textContent = text
    parent.append(node)
    return node
  }
  function interactive(node: SVGElement, label: string, connection?: Connection) {
    node.setAttribute('role', 'button')
    node.setAttribute('aria-label', label)
    node.setAttribute('tabindex', '0')
    element('title', node, {}, label)
    node.onclick = () => {
      canvas.querySelector('.selected')?.classList.remove('selected')
      node.classList.add('selected')
      inspect(connection)
    }
    node.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        node.dispatchEvent(new MouseEvent('click'))
      }
    }
  }
  function card(x: number, y: number, name: string, type: string, detail: string, connection?: Connection) {
    const card = element('g', canvas, { transform: 'translate(' + x + ' ' + y + ')',
      class: !connection ? 'node center' : connection.edges[0]?.resolution === 'resolved' ? 'node' : 'node uncertain' })
    interactive(card, [name, type, detail].join(', '), connection)
    element('rect', card, { x: -112, y: -39, width: 224, height: 78, rx: 10 })
    for (const [i, line] of [type, name, detail].entries()) {
      const label = element('text', card, { x: -97, y: -18 + 23 * i, class: i === 1 ? 'name' : 'meta' }, line)
      if (label instanceof SVGTextElement && label.getComputedTextLength() > 194) {
        let end = Math.min(line.length, 32)
        do { label.textContent = line.slice(0, --end) + '…' } while (end > 1 && label.getComputedTextLength() > 194)
      }
    }
  }
  card(0, 0, focus.name, focus.type, focus.package)
  for (const incoming of [true, false]) {
    const side = groups.filter(group => group.incoming === incoming)
    const sign = incoming ? -1 : 1
    for (const [index, group] of side.entries()) {
      const y = compact ? sign * (index + 1) * 110 : (index - (side.length - 1) / 2) * 96
      const edge = group.edges[0]!
      const horizontal = incoming ? 'M-196 ' + y + ' C-151 ' + y + ' -157 0 -117 0' : 'M112 0 C152 0 151 ' + y + ' 191 ' + y
      const vertical = index === 0 ? (incoming ? 'M0 -71 V-44' : 'M0 39 V66')
        : (incoming ? 'M112 -220 H130 V0 H117' : 'M112 0 H130 V220 H117')
      const line = element('g', canvas, { class: edge.resolution === 'resolved' ? 'edge' : 'edge uncertain' })
      const d = compact ? vertical : horizontal
      element('path', line, { d, 'marker-end': 'url(#arrow)' })
      element('path', line, { d, class: 'hit' })
      line.onclick = () => inspect(group)
      card(compact ? 0 : sign * 308, y, group.node?.name ?? edge.reference, group.node?.type ?? edge.resolution,
        group.node?.package ?? edge.targetType ?? edge.kind, group)
    }
  }
}
