import type { Element } from '@xmldom/xmldom'
import type { Evidence, References } from './evidence.js'
import { formulaReferences } from './references.js'
import { contextObject, usage, value } from './xml-usage.js'

type Kind = Evidence['kind']
const targets = new Map([
  ['object', 'CustomObject'], ['sobjectType', 'CustomObject'], ['objectType', 'CustomObject'], ['referenceTo', 'CustomObject'],
  ['apexClass', 'ApexClass'], ['className', 'ApexClass'], ['flow', 'Flow'], ['flowName', 'Flow'],
  ['permissionSets', 'PermissionSet'], ['customPermission', 'CustomPermission'], ['valueSetName', 'GlobalValueSet'],
  ['recordType', 'RecordType'], ['layout', 'Layout'], ['apexPage', 'ApexPage'], ['quickActionName', 'QuickAction'],
])
const fields = new Set(['field', 'customField', 'summaryForeignKey', 'summarizedField', 'controllingField',
  'errorDisplayField', 'queriedFields', 'sortField', 'displayField'])
const effects = new Map<string, Kind>([
  ['PermissionSet', 'access'], ['Profile', 'access'], ['PermissionSetGroup', 'access'],
  ['Layout', 'ui'], ['FlexiPage', 'ui'], ['CustomTab', 'ui'], ['LightningComponentBundle', 'ui'],
  ['Flow', 'reads'], ['recordLookups', 'reads'], ['recordCreates', 'writes'], ['recordUpdates', 'writes'],
  ['recordDeletes', 'writes'], ['inputAssignments', 'writes'], ['filters', 'reads'],
])

type Context = { source: string; node: Element; object?: string; kind: Kind }

function leaf(node: Element, context: Context, refs: References, record?: string) {
  const key = node.localName!
  const raw = node.textContent ?? ''
  const text = raw.trim()
  if (!text) return
  const first = node.firstChild?.lineNumber ?? node.lineNumber ?? 1
  const line = first + (raw.match(/^\s*/)?.[0].split('\n').length ?? 1) - 1
  if (usage(context, key, text, line, refs)) return
  const { kind, object } = context
  const target = targets.get(key)
  if (target) {
    const callable = target === 'ApexClass' || target === 'Flow'
    refs.add(text, callable && kind !== 'access' ? 'calls' : kind, line, target)
  } else if (fields.has(key)) {
    refs.add(object && !text.includes('.') ? object + '.' + text : text, kind, line, 'CustomField')
  } else if (key === 'actionName' && value(context.node, 'actionType') === 'apex') {
    refs.add(text, 'calls', line, 'ApexClass')
  } else if (key === 'formula' || key === 'expression' || key === 'errorConditionFormula') {
    formulaReferences(raw, refs, first, object)
  } else if (key === 'elementReference' || key === 'assignToReference') {
    const field = /^\$Record(?:__Prior)?\.(\w+)$/.exec(text)?.[1]
    if (field) refs.add(record ? record + '.' + field : field, key === 'assignToReference' ? 'writes' : 'reads', line, 'CustomField')
  } else if (key === 'name' && context.node.localName === 'customPermissions') {
    refs.add(text, 'access', line, 'CustomPermission')
  } else if (key === 'componentName' && text.startsWith('c:')) {
    refs.add(text.slice(2), 'ui', line, 'LightningComponentBundle')
  } else if (key === 'fieldItem') {
    const field = text.replace(/^Record\./, '')
    refs.add(object && !field.includes('.') ? object + '.' + field : field, 'ui', line, 'CustomField')
  }
}

export function xmlReferences(root: Element, refs: References, owner: string | undefined, children: ReadonlyMap<string, string>) {
  const start = Array.from(root.children).find(e => e.localName === 'start')
  const record = start && value(start, 'object')
  const source = root.localName!
  const stack: Context[] = [{ source, node: root, object: contextObject(root, owner ?? record), kind: effects.get(source) ?? 'schema' }]
  while (stack.length) {
    const current = stack.pop()!
    current.object = value(current.node, 'object') ?? value(current.node, 'sobjectType') ?? current.object
    for (const node of Array.from(current.node.children)) {
      const key = node.localName!
      if (current.node === root && root.localName === 'CustomObject' && children.has(key)) continue
      if (node.children.length) {
        stack.push({ source, node, object: current.object, kind: effects.get(key) ?? current.kind })
      } else leaf(node, current, refs, record)
    }
  }
}
