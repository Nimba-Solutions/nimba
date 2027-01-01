const offline = document.getElementById('offline')

async function refresh() {
  if (!document.querySelector('[data-poll]')) return
  try {
    const response = await fetch(location.pathname, { cache: 'no-store' })
    // The session ended. The page itself says so and offers to sign in.
    if (response.status === 401 || response.status === 403) return location.reload()
    if (!response.ok) throw new Error(String(response.status))
    const next = new DOMParser().parseFromString(await response.text(), 'text/html')
    for (const region of document.querySelectorAll('[data-live]')) {
      const update = next.getElementById(region.id)
      if (!update) return location.reload()
      replace(region, update)
    }
    offline.textContent = ''
  } catch {
    offline.textContent = 'This page cannot reach the server. It will keep trying. An install in progress continues.'
  }
  setTimeout(refresh, 2000)
}
setTimeout(refresh, 1000)

/** Update a region, and keep the logs that the reader opened. */
function replace(region, update) {
  const open = [...region.querySelectorAll('details[open]')]
  for (const { id } of open) update.querySelector(`[id="${id}"]`)?.setAttribute('open', '')
  // Screen readers announce a changed region, so leave an unchanged one alone.
  if (region.innerHTML === update.innerHTML) return
  const focused = region.contains(document.activeElement) && document.activeElement.closest('details')?.id
  const places = open.map(({ id }) => [id, logOf(region, id)]).map(([id, log]) => [id, log.scrollTop, log.scrollHeight - log.scrollTop - log.clientHeight < 5])
  region.innerHTML = update.innerHTML
  // A log that was read to its end follows the new lines.
  for (const [id, top, atEnd] of places) {
    const log = logOf(region, id)
    if (log) log.scrollTop = atEnd ? log.scrollHeight : top
  }
  if (focused) region.querySelector(`[id="${focused}"] summary`)?.focus()
}

const logOf = (region, id) => region.querySelector(`[id="${id}"] pre`)
