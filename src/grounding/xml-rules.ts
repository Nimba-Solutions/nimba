import type { Element } from '@xmldom/xmldom'
import type { References } from './evidence.js'
import { fieldPath, formulaReferences } from './expressions.js'
import { value } from './xml-usage.js'

const operations = new Set(['Workflow', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules',
  'ApprovalProcess', 'SharingRules', 'MatchingRules', 'DuplicateRule'])
const audience = new Map([
  ['group', 'Group'], ['role', 'Role'], ['roleAndSubordinates', 'Role'],
  ['roleAndSubordinatesInternal', 'Role'], ['queue', 'Queue'], ['parentRole', 'Role'],
])
const access = new Set(['SharingRules', 'Queue', 'Group', 'Role'])
type Context = { source: string; node: Element; object?: string }

function recipients({ source, node }: Context, key: string, text: string, line: number, refs: References) {
  if (access.has(source)) {
    const target = audience.get(key)
    if (target) refs.add(text, 'access', line, target, 'audience')
    else if (key === 'sobjectType' && source === 'Queue') refs.add(text, 'access', line, 'CustomObject', 'queue')
    else return false
  } else if (key === 'assignedTo' && value(node, 'assignedToType') === 'Queue') {
    refs.add(text, 'access', line, 'Queue', 'assignee')
  } else if (key === 'recipient' && node.localName === 'recipients') {
    const type = value(node, 'type')
    if (type && ['group', 'role', 'queue'].includes(type)) refs.add(text, 'access', line, audience.get(type), 'recipient')
  } else return false
  return true
}

export function ruleLeaf(context: Context, key: string, raw: string, first: number, line: number, refs: References) {
  const { source, node, object } = context
  const text = raw.trim()
  if (source === 'RestrictionRule') {
    if (key === 'targetEntity') refs.add(text, 'access', line, 'CustomObject', 'restriction')
    if (key === 'recordFilter' || key === 'userCriteria') {
      const owner = key === 'userCriteria' ? 'User' : object
      const field = /^(\w+(?:\.\w+)*)\s*(?:[!=<>]|\bIN\b)/i.exec(text)?.[1]
      if (field && owner) fieldPath(refs, owner + '.' + field, 'access', line, 'criteria')
    }
    return true
  }
  if (!operations.has(source) && !access.has(source)) return false
  if (recipients(context, key, text, line, refs)) return true
  if (key === 'formula' || key === 'booleanFormula') {
    formulaReferences(raw, refs, first, { owner: object }, 'formula')
  } else if (key === 'template' || key === 'emailTemplate' || key === 'templateName') {
    refs.add(text, 'ui', line, 'EmailTemplate', 'template')
  } else if (key === 'field' || key === 'valueField' || key === 'timeSource' || key === 'lookupValueField') {
    const update = key === 'field' && node.localName === 'fieldUpdates'
    const kind = update ? 'writes' : source === 'SharingRules' ? 'access' : 'reads'
    if (key !== 'timeSource' || text.includes('.')) {
      const path = object && !text.includes('.') ? object + '.' + text : text
      fieldPath(refs, path, kind, line, update ? 'update' : 'criteria')
    }
  } else if (key === 'flow') refs.add(text, 'calls', line, 'Flow', 'workflow')
  else return false
  return true
}
