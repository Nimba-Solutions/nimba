import { DOMParser, type Element } from '@xmldom/xmldom'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'
import { lineNumbers, mask } from './evidence.js'
import { value } from './xml-usage.js'

export type FlowFinding = {
  rule: string
  element: string
  line: number
  message: string
  severity: 'warning' | 'error'
}

const invalid = () => new NimbaError('METADATA_XML', 'Check that the file contains valid Salesforce Flow XML.')
const limit = () => new NimbaError('METADATA_SCAN_LIMIT', 'The Flow exceeds the analysis limits. Review its XML separately.')
const writes = new Set(['recordCreates', 'recordUpdates', 'recordDeletes'])
const fallible = new Set([...writes, 'recordLookups', 'actionCalls', 'subflows'])
const valueTags = new Set(['stringValue', 'stringValues', 'defaultValue', 'text', 'fieldText', 'expression', 'filterFormula', 'formula'])
const children = (node: Element) => Array.from(node.children)
const child = (node: Element, key: string) => children(node).find(item => item.localName === key)
const position = (node: Element) => node.lineNumber ?? 1

function documentRoot(source: string) {
  if (Buffer.byteLength(source) > 4 * 1024 * 1024) throw limit()
  if (/<!DOCTYPE/i.test(source)) throw invalid()
  try {
    const parser = new DOMParser({ locator: true, onError: () => { throw invalid() } })
    const root = parser.parseFromString(source, 'text/xml').documentElement
    if (root?.localName !== 'Flow') throw invalid()
    return root
  } catch { throw invalid() }
}

function connector(node: Element, key: string) {
  const link = child(node, key)
  return link && value(link, 'targetReference')
}

function safeName(node: Element) {
  const name = value(node, 'name')
  if (!name || !/^[A-Za-z_]\w{0,127}$/.test(name) || sensitiveSource(name)) return 'Flow'
  if (/[a-z0-9]{15}/i.test(name) && /\d.*\d.*\d/.test(name)) return 'Flow'
  return name
}

function literalLines(node: Element) {
  const raw = node.textContent ?? ''
  const text = raw.replace(/\/\*[\s\S]*?(?:\*\/|$)|<!--[\s\S]*?(?:-->|$)/g, mask)
  const line = lineNumbers(text, node.firstChild?.lineNumber ?? position(node))
  const hits = new Map<string, number>()
  for (const match of text.matchAll(/\b[0-9a][a-z0-9]{14}(?:[a-z0-9]{3})?\b/gi)) {
    if (!/\d.*\d.*\d/.test(match[0])) continue
    const at = line(match.index)
    hits.set(at + ':' + match[0], at)
    if (hits.size > 5000) throw limit()
  }
  return hits.values()
}

type ElementInfo = { node: Element; name?: string; targets: Set<string>; literals: number[] }

function inspect(root: Element) {
  const elements: ElementInfo[] = []
  let remaining = 100_000
  for (const node of children(root)) {
    const targets = new Set<string>()
    const literals: number[] = []
    const stack = [{ current: node, depth: 1 }]
    while (stack.length) {
      const { current, depth } = stack.pop()!
      if (--remaining < 0 || depth > 100) throw limit()
      const nested = children(current)
      if (nested.length) {
        for (const item of nested) stack.push({ current: item, depth: depth + 1 })
      } else if (current.localName === 'targetReference' && /connector$/i.test(current.parentElement?.localName ?? '')) {
        const target = current.textContent?.trim()
        if (target) targets.add(target)
      } else if (valueTags.has(current.localName!)) {
        for (const line of literalLines(current)) literals.push(line)
      }
    }
    elements.push({ node, name: value(node, 'name'), targets, literals })
  }
  return elements
}

// Walk each iteration path separately. A nested loop's exit still runs inside its outer loop.
function loopBodies(elements: ElementInfo[]) {
  const byName = new Map<string, ElementInfo>()
  for (const item of elements) if (item.name) byName.set(item.name, item)
  const bodies = new Set<Element>()
  let budget = 500_000
  for (const { node, name } of elements) {
    if (node.localName !== 'loops') continue
    const next = connector(node, 'nextValueConnector')
    if (!next) continue
    const seen = new Set([name, connector(node, 'noMoreValuesConnector')])
    const pending = [next]
    while (pending.length) {
      if (--budget < 0) throw limit()
      const current = pending.pop()!
      if (seen.has(current)) continue
      seen.add(current)
      const step = byName.get(current)
      if (!step) continue
      bodies.add(step.node)
      for (const target of step.targets) pending.push(target)
    }
  }
  return bodies
}

function afterSave(root: Element) {
  const start = child(root, 'start')
  if (!start || value(start, 'triggerType') !== 'RecordAfterSave' ||
    !['Update', 'CreateAndUpdate'].includes(value(start, 'recordTriggerType') ?? '') ||
    value(start, 'doesRequireRecordChangedToMeetCriteria') === 'true') return
  return { object: value(start, 'object') }
}

function mayReenter(update: Element, object?: string) {
  if (value(update, 'inputReference') === '$Record') return true
  if (!object || object !== value(update, 'object')) return false
  return children(update).some(filter => {
    if (filter.localName !== 'filters' || value(filter, 'field') !== 'Id' || value(filter, 'operator') !== 'EqualTo') return false
    const id = child(filter, 'value')
    return id && value(id, 'elementReference') === '$Record.Id'
  })
}

export function flowChecks(source: string): FlowFinding[] {
  const root = documentRoot(source)
  const start = afterSave(root)
  const elements = inspect(root)
  const inside = loopBodies(elements)
  const findings: FlowFinding[] = []
  for (const { node, literals } of elements) {
    const type = node.localName!
    const element = safeName(node)
    const add = (rule: string, message: string, severity: FlowFinding['severity'] = 'warning', line = position(node)) => {
      if (findings.length >= 5000) throw limit()
      findings.push({ rule, element, message, severity, line })
    }
    if (inside.has(node) && type === 'recordLookups') {
      add('soql-in-loop', 'Get Records can run a query on every iteration. Fetch the records before the loop.', 'error')
    }
    if (inside.has(node) && writes.has(type)) {
      add('dml-in-loop', 'This operation can write records on every iteration. Collect the records and save them after the loop.', 'error')
    }
    if (fallible.has(type) && !connector(node, 'faultConnector')) {
      add('missing-fault-path', 'This element has no fault path. Add a connector to handle failures.')
    }
    if (type === 'runInMode' && node.textContent?.trim() === 'SystemModeWithoutSharing') {
      add('system-without-sharing', 'The Flow runs without record sharing. Verify who can launch it and which records they can access.')
    }
    if (type === 'recordUpdates' && start && mayReenter(node, start.object)) {
      add('recursive-update', 'Updating the triggering record after save may run this Flow again. Check the entry conditions or use a before-save update.')
    }
    for (const line of literals) {
      add('hardcoded-id', 'This value looks like a Salesforce record ID. Resolve the record in each org instead.', 'warning', line)
    }
  }
  return findings.sort((a, b) => a.line - b.line)
}
