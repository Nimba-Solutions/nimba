import { searchSources, type Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { redact } from '../services/redact.js'
import { sourceFiles } from './files.js'
import { supported } from './parse.js'
import { indexed, type Member } from './cache.js'
import { hotspots, impactedTests, testsFrom } from './analysis.js'
import { enrich, impact, target } from './impact.js'
import { semantic } from './semantic.js'
import { descriptions } from './ranking.js'
import { history } from './context.js'
import { dependencies } from './dependencies.js'
import { relationships } from './relationships.js'
import { cycles } from './cycles.js'
import { checkScope, type Entry, type MetadataRequest, type MetadataItem, type MetadataResult } from './query.js'

function merge(source: Member[], packages: Map<string, string>) {
  const expand = relationships(source)
  const entries = new Map<string, Entry>()
  for (const { path, type, name, label, description, help, dataType, evidence, inactive, testClass } of source) {
    const owner = packages.get(path)!
    const key = JSON.stringify([owner, type, name])
    let entry = entries.get(key)
    if (!entry) {
      entry = { item: { type, name, package: owner, paths: [] }, evidence: [] }
      entries.set(key, entry)
    }
    const item = entry.item
    if (inactive) entry.inactive = true
    if (testClass) entry.testClass = true
    item.paths.push(path)
    if (label) item.label = redact(label).slice(0, 200)
    if (description) item.description = redact(description).slice(0, 500)
    if (help) item.help = redact(help).slice(0, 300)
    if (dataType) item.dataType = dataType
    if (!evidence) throw new NimbaError('METADATA_EVIDENCE', 'Rebuild the metadata index to trace references.')
    for (const fact of evidence) {
      for (const link of expand(fact)) entry.evidence.push({ ...link, path })
    }
  }
  return [...entries.values()]
}

async function compare(items: MetadataItem[], org: Org, object: string) {
  const schema = await org.connection.describe(object)
  const visible = new Map(schema.fields.map(field => [field.name.toLowerCase(), {
    name: schema.name + '.' + field.name, label: redact(field.label), dataType: field.type,
  }]))
  const local = new Set<string>()
  for (const item of items) {
    const key = item.name.split('.')[1]!.toLowerCase()
    local.add(key)
    item.orgField = visible.get(key) ?? null
  }
  for (const [key, field] of visible) {
    if (!local.has(key)) items.push({ type: 'CustomField', ...field, paths: [], orgField: field })
  }
}

function fields(item: MetadataItem) {
  return [item.name, item.label ?? '', item.description ?? '', item.help ?? '', item.package ?? '', item.type,
    item.dataType ?? '', item.orgField?.label ?? '', item.orgField?.dataType ?? '']
}

export async function inventory(directory: string, signal?: AbortSignal) {
  const { files, packages, unsupported, skipped } = await sourceFiles(directory, supported, signal)
  const members = await indexed(directory, files)
  throwIfCancelled(signal)
  const entries = merge(members, packages)
  const fallback = [...new Set(members.filter(m => m.incomplete).map(m => m.path))]
  return { entries, files, coverage: { files: files.size, components: entries.length, unsupported, skipped, fallback } }
}

export function metadata<T extends MetadataRequest>(directory: string, request: T, org?: Org, signal?: AbortSignal, logger?: Logger): Promise<MetadataResult<T>>
export async function metadata(directory: string, request: MetadataRequest, org?: Org, signal?: AbortSignal, logger?: Logger): Promise<MetadataResult> {
  checkScope(request)
  if ('checkFlows' in request) {
    const { flowAudit } = await import('./flow-audit.js')
    const { findings, scanned } = await flowAudit(directory, request.since, signal)
    const introduced = findings.filter(f => f.status === 'new').length
    findings.sort((a, b) => Number(b.status === 'new') - Number(a.status === 'new') ||
      a.severity.localeCompare(b.severity) || a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule))
    const offset = request.offset ?? 0
    const items = findings.slice(offset, offset + (request.limit ?? 10))
    return { scope: 'flow-checks', scanned, total: findings.length, introduced, items, offset, truncated: findings.length > offset + items.length }
  }
  const { entries, coverage } = await inventory(directory, signal)
  if ('base' in request) {
    const { changes } = await import('./changes.js')
    const delta = await changes(directory, entries, request.base, signal)
    const paths = new Set(delta.components)
    const seeds = new Set<string>()
    for (const [i, entry] of entries.entries()) {
      if (entry.item.paths.some(path => paths.has(path.replaceAll('\\', '/')))) seeds.add(String(i))
    }
    return { ...testsFrom(entries, seeds, request), coverage, changes: delta }
  }
  if ('tests' in request) return { ...impactedTests(entries, request), coverage }
  if ('hotspots' in request) return { ...hotspots(entries, request), coverage }
  if ('components' in request) return dependencies(directory, entries, request, coverage, org, signal)
  if ('cycles' in request) return { scope: 'package-cycles', ...await cycles(directory, entries, request.limit ?? 10, signal) }
  if ('history' in request) {
    const entry = target(entries, { name: request.history, type: request.type, package: request.package })
    return history(directory, entry.item, request.limit ?? 10, signal)
  }
  if ('name' in request) return impact(entries, request)
  const { object, type, limit = 10 } = request
  const source = entries.map(entry => entry.item)
  const items = source.filter(item => !object ||
    item.type === 'CustomField' && item.name.toLowerCase().startsWith(object.toLowerCase() + '.'))
  if (request.org) {
    if (!org || !object) throw new NimbaError('METADATA_ORG', 'Connect the selected org before comparing fields.')
    await compare(items, org, object)
    throwIfCancelled(signal)
  }
  const matches = items.filter(item => (!type || type === item.type) && (!request.package || item.package === request.package))
  const ranked = request.semantic ? await semantic({ directory, items: matches, query: request.query,
    limit: limit + 1, logger, signal, describe: descriptions(source) })
    : searchSources(matches, request.query, fields, limit + 1)
  const results = ranked.slice(0, limit)
  if (request.context && results.length) enrich(entries, results)
  return { scope: request.org ? 'source-and-org-fields' : 'source', org: request.org,
    items: results, truncated: ranked.length > limit }
}
