import type { Element } from '@xmldom/xmldom'
import type { References } from './evidence.js'
import { formulaReferences, mergeFields, operand } from './expressions.js'
import { value } from './xml-usage.js'
import { flowOutbound } from './outbound.js'

const mutations = new Set(['recordCreates', 'recordUpdates', 'recordDeletes'])
const pointers = new Set(['elementReference', 'assignToReference', 'leftValueReference', 'inputReference',
  'outputReference', 'collectionReference', 'rightValueReference'])
const actions = new Map([['apex', 'ApexClass'], ['flow', 'Flow'], ['quickAction', 'QuickAction']])

type Scope = { mode: 'flow'; owner?: string; variables: Map<string, string> }

export function flowScope(root: Element): Scope {
  const variables = new Map<string, string>()
  const elements = Array.from(root.children)
  const start = elements.find(item => item.localName === 'start')
  let owner = start && value(start, 'object')
  for (const node of elements) {
    const name = value(node, 'name')
    if (!name) continue
    if (node.localName === 'processMetadataValues' && name === 'ObjectType') {
      const type = value(node, 'value')
      if (type && /^\w+$/.test(type)) owner ??= type
    }
    const type = value(node, 'object') ?? value(node, 'objectType')
    if (type && /^\w+$/.test(type)) variables.set(name.toLowerCase(), type)
  }
  if (owner) variables.set('$record', owner)
  for (const node of elements) {
    if (node.localName !== 'loops') continue
    const collection = value(node, 'collectionReference')
    const type = collection && variables.get(collection.toLowerCase())
    const name = value(node, 'name')
    if (name && type) variables.set(name.toLowerCase(), type)
  }
  return { mode: 'flow', owner, variables }
}

export function flowLeaf(scope: Scope, node: Element, key: string, raw: string, first: number, line: number, refs: References) {
  const text = raw.trim()
  const parent = node.localName!
  if (pointers.has(key)) {
    const writes = key === 'assignToReference' || key === 'outputReference' ||
      (key === 'inputReference' && mutations.has(parent))
    operand(text, scope, refs, line, writes ? 'writes' : 'reads')
  } else if (key === 'expression' || key === 'formula' || key === 'filterFormula' || key === 'validationRuleFormula') {
    formulaReferences(raw, refs, first, scope, 'formula')
  } else if (key === 'fieldText' || (key === 'text' && parent === 'textTemplates') || key === 'stringValue') {
    mergeFields(raw, refs, first, scope)
  } else if (key === 'actionName') {
    const action = value(node, 'actionType')
    flowOutbound(action, text, line, refs)
    const type = action && actions.get(action)
    if (type) refs.add(text, 'calls', line, type, type === 'ApexClass' ? undefined : 'action')
    if (action === 'emailAlert' && /^\w+\.\w+$/.test(text)) {
      refs.add(text.split('.')[0], 'calls', line, 'Workflow', 'email-alert')
    }
  } else if (key === 'extensionName' && text.startsWith('c:')) {
    refs.add(text.slice(2), 'ui', line, 'LightningComponentBundle', 'screen')
  } else if (key === 'apexClass' && parent === 'variables') {
    refs.add(text, 'schema', line, 'ApexClass', 'variable')
  } else if (key === 'name' && parent === 'processMetadataValues' && text === 'ObjectType') {
    refs.add(scope.owner, 'reads', line, 'CustomObject', 'trigger')
  } else return false
  return true
}
