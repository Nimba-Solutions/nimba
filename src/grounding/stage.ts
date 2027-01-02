import { NimbaError } from '../errors.js'
import { inventory } from './catalog.js'
import { dependencies } from './dependencies.js'
import { dependencyFields } from './query.js'

/** Build from the same screened bytes as the graph. Never reread paths supplied in a saved report. */
export async function extractionSource(directory: string, components: string[]) {
  const selection = dependencyFields.components.parse(components)
  const { entries, coverage, files } = await inventory(directory)
  const { plan } = await dependencies(directory, entries, { components: selection, plan: true }, coverage)
  if (!plan?.move.length) throw new NimbaError('METADATA_EMPTY', 'Select at least one component to validate.')
  const selected = new Map<string, string>()
  const names = new Set<string>()
  const move = new Set(plan.move)
  for (const id of move) {
    const { name, type, paths } = entries[Number(id)]!.item
    const key = type + ':' + name.toLowerCase()
    if (names.has(key)) throw new NimbaError('METADATA_AMBIGUOUS', 'The package contains duplicate members. Check ' + name + '.')
    names.add(key)
    for (const path of paths) {
      const body = files.get(path)
      if (body === undefined || coverage.fallback.includes(path)) {
        throw new NimbaError('METADATA_PARTIAL', 'Fix incomplete source before validating ' + path + '.')
      }
      selected.set(path, body)
    }
  }
  for (const [i, entry] of entries.entries()) {
    if (!move.has(String(i)) && entry.item.paths.some(path => selected.has(path))) {
      throw new NimbaError('METADATA_SPLIT', 'Split the file containing ' + entry.item.name + ' before validating a partial extraction.')
    }
  }
  return { files: selected, manifest: plan.manifest, blockers: plan.blockers }
}
