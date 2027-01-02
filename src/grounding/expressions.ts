import { lineNumbers, mask, type Evidence, type References } from './evidence.js'
import { codeOnly } from './references.js'

type Kind = Evidence['kind']
type Scope = {
  owner?: string
  variables?: ReadonlyMap<string, string>
  mode?: 'flow' | 'email' | 'formula'
}
const constants = new Set(['true', 'false', 'null', 'and', 'or', 'not', 'xor'])
const globals = new Map([['$user', 'User'], ['$profile', 'Profile'], ['$organization', 'Organization']])

export function fieldPath(refs: References, path: string, kind: Kind, line: number, role?: string) {
  refs.add(path, kind, line, path.split('.').length > 2 ? 'Relationship' : 'CustomField', role)
}

function special(root: string, parts: string[], refs: References, line: number) {
  const name = parts[0]
  if (root === '$permission') refs.add(name, 'access', line, 'CustomPermission', 'permission')
  else if (root === '$label') refs.add(parts.at(-1), 'reads', line, 'CustomLabel', 'label')
  else if (root === '$setup' && parts.length === 2) fieldPath(refs, parts.join('.'), 'reads', line, 'setting')
  else if (root === '$custommetadata' && parts.length === 3 && name?.endsWith('__mdt')) {
    fieldPath(refs, name + '.' + parts[2], 'reads', line, 'metadata')
  } else if (root === '$objecttype' && parts[1]?.toLowerCase() === 'fields' && parts[2]) {
    fieldPath(refs, name + '.' + parts[2], 'reads', line, 'schema')
  }
}

/** Only resolve Flow variables with known record types. Formula fields can use bare API names. */
export function operand(token: string, scope: Scope, refs: References, line: number, kind: Kind = 'reads', role?: string) {
  if (!/^\$?[a-z_]\w*(?:\.[a-z_]\w*){0,14}$/i.test(token)) return
  const [first, ...parts] = token.split('.')
  const root = first!.toLowerCase()
  const record = root === '$record' || root === '$record__prior'
  const owner = record ? scope.owner : globals.get(root) ?? scope.variables?.get(root)
  if (owner) {
    if (parts.length) fieldPath(refs, [owner, ...parts].join('.'), kind, line, role)
    else if (scope.mode === 'flow') refs.add(owner, kind, line, 'CustomObject', role)
  } else if (root.startsWith('$')) {
    special(root, parts, refs, line)
  } else if (scope.mode === 'email') {
    if (parts.length && !['recipient', 'relatedto', 'sender', 'receivinguser'].includes(root)) {
      fieldPath(refs, token, kind, line, role)
    }
  } else if (scope.mode !== 'flow' && scope.owner && !constants.has(root)) {
    const relative = parts.length && (root === scope.owner.toLowerCase() || root.endsWith('__c'))
    fieldPath(refs, relative ? token : scope.owner + '.' + token, kind, line, role)
  }
}

export function formulaReferences(source: string, refs: References, first: number, scope: Scope, role?: string) {
  const code = codeOnly(source)
  const line = lineNumbers(source, first)
  for (const match of code.matchAll(/(?<![\w$.])\$?[a-z_]\w*(?:\.\w+)*/gi)) {
    const next = match.index + match[0].length
    if (/^\s*\(/.test(code.slice(next))) continue
    operand(match[0], scope, refs, line(match.index), 'reads', role)
  }
}

export function mergeFields(text: string, refs: References, first: number, scope: Scope) {
  const source = text.replace(/<!--[\s\S]*?(?:-->|$)/g, mask)
  const line = lineNumbers(source, first)
  for (const match of source.matchAll(/\{!([^{}]+)\}|\{\{\{\s*([\w$.]+)\s*\}\}\}/g)) {
    if (match[2]) operand(match[2], scope, refs, line(match.index), 'reads', 'merge')
    else formulaReferences(match[1]!, refs, line(match.index), scope, 'merge')
  }
}

export function emailReferences(source: string, refs: References) {
  const markup = source.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, mask)
  const header = /<messaging:emailTemplate\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i.exec(markup)
  const variables = new Map([['sender', 'User'], ['receivinguser', 'User']])
  if (header) {
    const line = lineNumbers(markup)
    for (const attr of header[0].matchAll(/\s([\w:-]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
      const key = attr[1]!.toLowerCase()
      const type = attr[2]!.slice(1, -1).trim()
      if ((key !== 'recipienttype' && key !== 'relatedtotype') || !/^\w+$/.test(type)) continue
      const role = key === 'recipienttype' ? 'recipient' : 'relatedto'
      variables.set(role, type)
      refs.add(type, 'reads', line(header.index + attr.index + 1), 'CustomObject', role)
    }
    for (const tag of markup.matchAll(/<c:(\w+)(?=\s|\/?>)/gi)) {
      refs.add(tag[1], 'ui', line(tag.index), 'ApexComponent', 'component')
    }
  }
  mergeFields(markup, refs, 1, { mode: 'email', variables })
}
