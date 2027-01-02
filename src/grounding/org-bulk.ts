import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { parse } from 'csv-parse'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { componentId } from './org-components.js'
import { dependencyColumns, readDependency, type Endpoint, type Pair } from './org-reference.js'
import type { OrgComponent, OrgEvidence, Vertex } from './report.js'

const invalid = () => new NimbaError('METADATA_BULK_CSV',
  'Use a comma-separated Salesforce dependency export with the ID, type, name and namespace of both components.')
const limit = () => new NimbaError('METADATA_BULK_LIMIT',
  'Use a smaller export or select fewer components. The limits are 24 MiB, fewer than 100,000 rows and at most 5,000 matching rows.')

async function* chunks(bytes: Buffer) {
  for (let i = 0; i < bytes.length; i += 65536) {
    yield bytes.subarray(i, i + 65536)
    await setImmediate()
  }
}

function validate(side: Endpoint) {
  if (!/^[A-Za-z]\w*$/.test(side.type) || side.namespace && !/^[A-Za-z]\w*$/.test(side.namespace) ||
    !side.name.trim() || /\b\d[A-Za-z0-9]{14}(?:[A-Za-z0-9]{3})?\b/.test(side.name)) throw invalid()
  if (side.id && !componentId.test(side.id) && !(side.type === 'StandardEntity' && side.id === side.name)) throw invalid()
}

async function rows(csv: string, accept: (pair: Pair) => void, signal?: AbortSignal) {
  if (Buffer.byteLength(csv) > 24 * 1024 * 1024) throw limit()
  if (csv.includes('\uFFFD')) throw invalid()
  let header = false
  let count = 0
  const parser = parse({
    bom: true, max_record_size: 8192, record_delimiter: ['\r\n', '\n'],
    columns(names: string[]) {
      if (names.length !== dependencyColumns.length || !dependencyColumns.every(column => names.includes(column))) throw invalid()
      header = true
      return names
    },
    cast: value => value === '' ? null : value,
  })
  try {
    for await (const record of Readable.from(chunks(Buffer.from(csv))).pipe(parser)) {
      throwIfCancelled(signal)
      if (++count >= 100000) throw limit()
      const pair = readDependency(record)
      validate(pair.from)
      validate(pair.to)
      accept(pair)
    }
    if (!header) throw invalid()
    throwIfCancelled(signal)
  } catch (error) {
    if (error instanceof NimbaError && error.code !== 'METADATA_ORG_REFERENCE') throw error
    // CSV diagnostics can contain the original cells.
    throw invalid()
  }
}

const key = (component: { type: string; name: string }) => JSON.stringify([component.type, component.name.toLowerCase()])

function display({ name, type, namespace }: Endpoint, warnings: Set<string>): OrgComponent {
  if (type === 'Report' && !name.includes('/')) warnings.add('The export omits some report folders. Verify report names in Salesforce.')
  if (type === 'CustomField' && !name.includes('.')) warnings.add('The export omits some field owners. Verify the object for each unqualified field.')
  if (type === 'Flow') warnings.add('The export does not establish which Flow versions are active.')
  return { type, name, ...namespace && { namespace }, ...type === 'Flow' && { version: 'unknown' } }
}

/** A CSV can be one page of a filtered query. Only report positive evidence for unambiguous local selections. */
export async function bulkDependencies(csv: string, seeds: Vertex[], direction: 'uses' | 'used-by' | 'both',
  signal?: AbortSignal): Promise<OrgEvidence> {
  throwIfCancelled(signal)
  if (!seeds.length || seeds.length > 10) throw new NimbaError('METADATA_ORG_SELECTION', 'Select 1 to 10 components for an export comparison.')
  const selected = new Map(seeds.map(seed => [key(seed), seed.id]))
  const ambiguous = () => new NimbaError('METADATA_BULK_AMBIGUOUS', 'The selected name matches multiple components. Narrow the export or selection.')
  if (selected.size !== seeds.length) throw ambiguous()
  const identities = new Map<string, string>()
  const checked = new Set<string>()
  const warnings = new Set(['The CSV cannot verify the source org, export date or completeness. Only matching rows are shown.'])
  const matches = new Map<string, Pair>()
  let count = 0
  function match(side: Endpoint, include: boolean) {
    if (side.namespace || side.type === 'Flow' || side.type === 'CustomField' && !side.name.includes('.') ||
      side.type === 'Report' && !side.name.includes('/')) return false
    const seed = selected.get(key(side))
    if (!seed) return false
    if (!side.id || identities.has(seed) && identities.get(seed) !== side.id) throw ambiguous()
    identities.set(seed, side.id)
    if (include) checked.add(seed)
    return include
  }
  await rows(csv, pair => {
    const from = match(pair.from, direction !== 'used-by')
    const to = match(pair.to, direction !== 'uses')
    if (!from && !to) return
    if (++count > 5000) throw limit()
    matches.set(JSON.stringify(pair), pair)
  }, signal)
  if (checked.size < seeds.length) warnings.add('Some selections have no exact match. Use unnamespaced API names. Flow labels cannot identify a local Flow.')
  const references = [...matches.values()].map(pair => ({ from: display(pair.from, warnings), to: display(pair.to, warnings) }))
  return { checked: [...checked], references, warnings: [...warnings] }
}
