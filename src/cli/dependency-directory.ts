import type { Extraction, Vertex } from '../grounding/report.js'

/** Search every component, or browse a section of the proposed package extraction. */
export function directory(nodes: Map<string, Vertex>, plan: Extraction | undefined, select: (node: Vertex) => void) {
  const dialog = document.querySelector('dialog')!
  const input = document.querySelector('input')!
  const byId = (id: string) => document.getElementById(id)!
  const results = byId('results')
  const tabs = byId('categories')
  const planButton = byId('plan')
  const labels = { move: 'Move', shared: 'Keep shared', external: 'Other packages', consumers: 'Consumers',
    access: 'Access', ui: 'User interface', blockers: 'Blockers' }
  let entries: (string | Vertex)[] = []
  let page = 0
  const size = 40
  function render() {
    const query = input.value.trim().toLowerCase()
    const matches = entries.filter(entry => typeof entry === 'string' ? entry.toLowerCase().includes(query)
      : [entry.name, entry.package, entry.type].some(value => value.toLowerCase().includes(query)))
    const start = page * size
    results.replaceChildren()
    byId('matches').textContent = matches.length
      ? (start + 1) + ' to ' + Math.min(start + size, matches.length) + ' of ' + matches.length : 'No matches'
    byId('back').toggleAttribute('disabled', start === 0)
    byId('more').toggleAttribute('disabled', start + size >= matches.length)
    byId('paging').hidden = matches.length <= size
    for (const item of matches.slice(start, start + size)) {
      if (typeof item === 'string') {
        const issue = document.createElement('p')
        issue.textContent = item
        results.append(issue)
      } else {
        const row = document.createElement('button')
        row.textContent = item.name
        row.onclick = () => { dialog.close(); select(item) }
        const detail = document.createElement('small')
        detail.textContent = item.type + ' · ' + item.package
        row.append(detail)
        results.append(row)
      }
    }
    results.scrollTop = 0
  }
  function choose(key?: keyof typeof labels) {
    entries = plan && key ? key === 'blockers' ? plan.blockers : plan[key].flatMap(id => nodes.get(id) ?? []) : [...nodes.values()]
    for (const tab of tabs.querySelectorAll('button')) tab.setAttribute('aria-pressed', String(tab.value === key))
    input.placeholder = key === 'blockers' ? 'Search blockers' : 'Name, type or package'
    input.setAttribute('aria-label', input.placeholder)
    input.value = ''
    page = 0
    render()
  }
  function open(planView: boolean) {
    tabs.hidden = !planView
    byId('search-title').textContent = planView ? 'Extraction plan' : 'Find component'
    choose(planView ? 'move' : undefined)
    dialog.showModal()
    input.focus()
  }
  if (plan) {
    planButton.hidden = false
    planButton.onclick = () => open(true)
    for (const key of ['move', 'shared', 'external', 'consumers', 'access', 'ui', 'blockers'] as const) {
      const tab = document.createElement('button')
      tab.value = key
      tab.textContent = labels[key] + ' · ' + plan[key].length
      tab.onclick = () => choose(key)
      tabs.append(tab)
    }
  }
  input.oninput = () => { page = 0; render() }
  byId('back').onclick = () => { page--; render() }
  byId('more').onclick = () => { page++; render() }
  byId('find').onclick = () => open(false)
  byId('close').onclick = () => dialog.close()
  document.addEventListener('keydown', event => {
    if (!dialog.open && event.key === '/') { event.preventDefault(); open(false) }
  })
  return labels
}
