import { resolve } from 'node:path'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { sourceFiles } from '../dist/grounding/files.js'
import { aliases } from '../dist/grounding/impact.js'
import { parse } from '../dist/grounding/parse.js'

// The oracle uses a different XML reader and derives target identities from DX filenames.
// Count each distinct (source file, role, target type, API name) once, regardless of line wrapping.
const xml = new XMLParser({
  removeNSPrefix: true, ignoreAttributes: false, processEntities: false,
  parseTagValue: false, parseAttributeValue: false,
})
const list = value => value === undefined ? [] : Array.isArray(value) ? value : [value]
const custom = /__c$/i
const sources = {
  listView: /(?:^|\/)objects\/(\w+)\/listViews\/[^/]+\.listView-meta\.xml$/,
  visualforce: /(?:^|\/)(?:pages\/[^/]+\.page|components\/[^/]+\.component)$/,
  permissions: /(?:^|\/)(?:profiles\/[^/]+\.profile|permissionsets\/[^/]+\.permissionset)-meta\.xml$/,
}

function oracle(body, family, match, add) {
  if (/<!DOCTYPE/i.test(body)) throw new Error()
  if (family !== 'visualforce' && XMLValidator.validate(body) !== true) throw new Error()
  const document = xml.parse(body)
  if (family === 'visualforce') {
    const attributes = Object.entries(document.page ?? document.component ?? {})
    if (!('page' in document || 'component' in document)) throw new Error()
    for (const [attribute, value] of attributes) {
      if (attribute.toLowerCase() === '@_controller') add('controller', value.trim())
      if (attribute.toLowerCase() === '@_extensions') {
        for (const name of value.split(',')) add('extension', name.trim())
      }
    }
  } else if (family === 'listView') {
    const view = document.ListView
    const field = (role, name) => {
      if (custom.test(name)) add(role, name.includes('.') ? name : match[1] + '.' + name)
    }
    for (const name of list(view.columns)) field('column', name)
    for (const filter of list(view.filters)) field('filter', filter.field)
  } else {
    // A fieldPermissions entry matters even when it explicitly denies access.
    const permissions = document.Profile ?? document.PermissionSet
    for (const grant of list(permissions.fieldPermissions)) add('fieldPermission', grant.field)
  }
}

function observed(path, body, family, add) {
  for (const item of parse(path, body)) {
    for (const fact of item.evidence ?? []) {
      const { role, kind, reference, targetType } = fact
      if (family === 'permissions' && targetType === 'CustomField' && kind === 'access') {
        add('fieldPermission', reference, fact)
      } else if (family === 'listView' && targetType === 'CustomField' && kind === 'reads' && custom.test(reference)) {
        add(role ?? 'unknown', reference, fact)
      } else if (family === 'visualforce' && targetType === 'ApexClass' && kind === 'calls') {
        add(role ?? 'unknown', reference, fact)
      }
    }
  }
}

const identity = (type, name) => type + ':' + name.toLowerCase()
function definition(path) {
  const field = /(?:^|\/)objects\/(\w+)\/fields\/(\w+)\.field-meta\.xml$/.exec(path)
  if (field) return identity('CustomField', field[1] + '.' + field[2])
  const cls = /(?:^|\/)classes\/(\w+)\.cls$/.exec(path)
  if (cls) return identity('ApexClass', cls[1])
}

// Give the resolver other components that can legally share a class or field name.
const peers = /(?:^|\/)(?:workflows\/[^/]+\.workflow|quickActions\/[^/]+\.quickAction)-meta\.xml$/

function targets(files) {
  const expected = new Map()
  const entries = []
  for (const [path, body] of files) {
    const id = definition(path)
    if (!id && !peers.test(path)) continue
    if (id) {
      const paths = expected.get(id) ?? []
      paths.push(path)
      expected.set(id, paths)
    }
    for (const item of parse(path, body)) entries.push({ item, path })
  }
  const lookup = aliases(entries)
  return { expected, resolveFact: fact => lookup(fact).map(id => entries[Number(id)].path) }
}

function scores(expected, actual) {
  let tp = 0
  for (const key of expected) if (actual.has(key)) tp++
  const fp = actual.size - tp, fn = expected.size - tp
  if (fp || fn) process.exitCode = 1
  return { expected: expected.size, observed: actual.size, tp, fp, fn,
    precision: actual.size ? tp / actual.size : null, recall: expected.size ? tp / expected.size : null }
}

function category() {
  return { expected: new Set(), observed: new Set(), local: new Set(), resolved: new Set(), missing: 0, ambiguous: 0 }
}

async function benchmark(directory) {
  const families = Object.entries(sources)
  const candidates = new Map()
  const { files } = await sourceFiles(resolve(directory), path => {
    const family = families.find(([, pattern]) => pattern.test(path))?.[0]
    if (family) candidates.set(path, family)
    else if (definition(path)) candidates.set(path, 'target')
    else if (peers.test(path)) candidates.set(path, 'peer')
    return candidates.has(path)
  })
  const skipped = { listView: 0, visualforce: 0, permissions: 0, target: 0, peer: 0 }
  for (const [path, family] of candidates) if (!files.has(path)) skipped[family]++
  const { expected, resolveFact } = targets(files)
  const rows = new Map(['column', 'filter', 'controller', 'extension', 'fieldPermission'].map(role => [role, category()]))
  const counts = { listView: 0, visualforce: 0, permissions: 0, skipped, unreadable: 0, invalid: 0 }
  for (const [path, body] of files) {
    const source = families.find(([, pattern]) => pattern.test(path))
    if (!source) continue
    const [family, pattern] = source
    counts[family]++
    const type = family === 'visualforce' ? 'ApexClass' : 'CustomField'
    const add = (role, name, fact) => {
      if (typeof name !== 'string' || !(family === 'visualforce' ? /^\w+(?:\.\w+)?$/ : /^\w+\.\w+$/).test(name)) {
        counts.invalid++
        return
      }
      if (!rows.has(role)) rows.set(role, category())
      const row = rows.get(role)
      const id = identity(type, name)
      const key = path + '\0' + id
      if (fact) {
        row.observed.add(key)
        const matches = resolveFact(fact)
        if (matches.length === 1) row.resolved.add(key + '\0' + matches[0])
      } else if (!row.expected.has(key)) {
        row.expected.add(key)
        const matches = expected.get(id) ?? []
        if (matches.length === 1) row.local.add(key + '\0' + matches[0])
        else if (matches.length) row.ambiguous++
        else row.missing++
      }
    }
    try {
      oracle(body, family, pattern.exec(path), add)
    } catch {
      counts.unreadable++
      continue
    }
    observed(path, body, family, add)
  }
  if (counts.unreadable || counts.invalid) process.exitCode = 1
  const results = {}
  for (const [role, row] of rows) {
    results[role] = { references: scores(row.expected, row.observed), links: scores(row.local, row.resolved),
      missingTargets: row.missing, ambiguousTargets: row.ambiguous }
  }
  const sample = [...rows.values()].reduce((total, row) => total + row.expected.size, 0)
  return { counts, sample, results }
}

const projects = process.argv.slice(2)
if (!projects.length) throw new Error('Supply one or more Salesforce DX checkout paths.')
for (const [index, directory] of projects.entries()) {
  try {
    console.log(JSON.stringify({ project: index + 1, ...await benchmark(directory) }))
  } catch {
    console.error('Could not benchmark checkout ' + (index + 1) + '. Check its DX project and rebuild Nimba.')
    process.exitCode = 1
  }
}
