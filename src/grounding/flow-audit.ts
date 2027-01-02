import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { sourceBaseline } from './changes.js'
import { safeSource, sourceFiles } from './files.js'
import { flowChecks, type FlowFinding } from './flow-checks.js'
import { supported } from './parse.js'

type Finding = FlowFinding & { path: string; status: 'existing' | 'new' | 'current' }
const isFlow = (path: string) => /(?:^|\/)flows\/[^/]+\.flow(?:-meta\.xml)?$/.test(path) && supported(path)
const key = ({ element, rule }: FlowFinding) => JSON.stringify([element, rule])
const partial = () => new NimbaError('METADATA_PARTIAL', 'At least one Flow failed the file safety checks. Review the source before running the audit again.')

function check(path: string, source: string, prior = false) {
  try { return flowChecks(source) }
  catch (error) {
    if (error instanceof NimbaError && error.code !== 'METADATA_XML') throw error
    throw new NimbaError('METADATA_XML', 'Check the Flow XML in ' + path + (prior ? ' at the base commit.' : '.'))
  }
}

/** Match within a single path. Each prior finding can account for exactly one current occurrence. */
function compare(path: string, current: FlowFinding[], previous: FlowFinding[]): Finding[] {
  const counts = new Map<string, number>()
  for (const finding of previous) counts.set(key(finding), (counts.get(key(finding)) ?? 0) + 1)
  return current.map(finding => {
    const id = key(finding)
    const remaining = counts.get(id) ?? 0
    if (remaining) counts.set(id, remaining - 1)
    return { ...finding, path, status: remaining ? 'existing' : 'new' }
  })
}

export async function flowAudit(root: string, base?: string, signal?: AbortSignal) {
  throwIfCancelled(signal)
  const previous = base === undefined ? undefined : await sourceBaseline(root, base, signal)
  const { files, skipped } = await sourceFiles(root, isFlow, signal, path => isFlow(path) || /(?:^|\/)flows$/.test(path))
  if (skipped) throw partial()
  const findings: Finding[] = []
  for (const [path, source] of files) {
    throwIfCancelled(signal)
    const current = check(path, source)
    if (previous) {
      const before = await previous(path, source)
      if (before !== undefined && !safeSource(before)) throw partial()
      const prior = before === undefined ? [] : before === source ? current : check(path, before, true)
      for (const finding of compare(path, current, prior)) findings.push(finding)
    } else {
      for (const finding of current) findings.push({ ...finding, path, status: 'current' })
    }
    if (findings.length > 25000) throw new NimbaError('METADATA_SCAN_LIMIT', 'The audit found more than 25,000 issues. Narrow the Flow selection with .forceignore.')
  }
  throwIfCancelled(signal)
  return { findings, scanned: files.size }
}
