import { SourceIndex, searchSources } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { redact } from '../services/redact.js'
import { sourceFiles } from './files.js'
import { parse, supported, type Component } from './parse.js'
import { impact } from './impact.js'
import { checkScope, type Entry, type MetadataRequest, type MetadataItem, type MetadataResult } from './query.js'

type Member = Component & { path: string }
const index = new SourceIndex<Member>()

function members(path: string, content: string): Member[] {
  try {
    return parse(path, content).map(component => ({ ...component, path }))
  } catch {
    throw new NimbaError('METADATA_PARSE', 'Cannot index ' + redact(path) + '. Check the metadata syntax.')
  }
}

function merge(source: Member[], packages: Map<string, string>) {
  const entries = new Map<string, Entry>()
  for (const { path, type, name, label, description, dataType, references } of source) {
    const owner = packages.get(path)!
    const key = JSON.stringify([owner, type, name])
    let entry = entries.get(key)
    if (!entry) {
      entry = { item: { type, name, package: owner, paths: [] }, references: new Set() }
      entries.set(key, entry)
    }
    const item = entry.item
    item.paths.push(path)
    if (label) item.label = redact(label).slice(0, 200)
    if (description) item.description = redact(description).slice(0, 500)
    if (dataType) item.dataType = dataType
    for (const ref of references) entry.references.add(ref)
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
  return [item.name, item.label ?? '', item.description ?? '', item.package ?? '', item.type,
    item.dataType ?? '', item.orgField?.label ?? '', item.orgField?.dataType ?? '']
}

export async function metadata(directory: string, request: MetadataRequest, org?: Org, signal?: AbortSignal): Promise<MetadataResult> {
  checkScope(request)
  const { files, packages } = await sourceFiles(directory, supported, signal)
  index.update(files, members)
  throwIfCancelled(signal)
  const entries = merge(index.values(), packages)
  if ('name' in request) return impact(entries, request)
  const { object, type, limit = 10 } = request
  const items = entries.map(entry => entry.item).filter(item => !object ||
    item.type === 'CustomField' && item.name.toLowerCase().startsWith(object.toLowerCase() + '.'))
  if (request.org) {
    if (!org || !object) throw new NimbaError('METADATA_ORG', 'Connect the selected org before comparing fields.')
    await compare(items, org, object)
    throwIfCancelled(signal)
  }
  const matches = items.filter(item => (!type || type === item.type) && (!request.package || item.package === request.package))
  const ranked = searchSources(matches, request.query, fields, limit + 1)
  return { scope: request.org ? 'source-and-org-fields' : 'source', org: request.org,
    items: ranked.slice(0, limit), truncated: ranked.length > limit }
}
