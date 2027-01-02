import { sensitiveSource } from '../services/redact.js'

export class References {
  private readonly names = new Set<string>()

  add(value?: string) {
    if (!value || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?$/.test(value) || sensitiveSource(value)) return
    if (value.includes('.')) this.names.add(value.slice(0, value.indexOf('.')))
    this.names.add(value)
  }

  list(self: string) {
    return [...this.names].filter(value => value !== self).sort()
  }
}

function modulePath(value: string, refs: References) {
  const match = /^@salesforce\/(schema|apex|label|customPermission|resourceUrl)\/(\w+)(?:\.(\w+))?/.exec(value)
  if (match) {
    const [, kind, name, field] = match
    refs.add(kind === 'schema' && field ? name + '.' + field : kind === 'label' ? field : name)
  } else if (/^c\/\w+$/.test(value)) refs.add(value.slice(2))
}

// Keep literals out of the index. Only recognized Salesforce imports contribute names.
function codeOnly(source: string, refs: References, js: boolean) {
  const ignored = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|'(?:\\[\s\S]|[^'\\])*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)/g
  return source.replace(ignored, (token: string) => {
    if (js && /^['"]/.test(token)) modulePath(token.slice(1, -1), refs)
    return ' '
  })
}

export function formulaReferences(source: string, refs: References, object?: string) {
  const code = codeOnly(source, refs, false)
  for (const [, parent, field] of code.matchAll(/\b(?:(\w+)\.)?(\w+__c)\b/gi)) {
    const owner = parent ?? object
    refs.add(owner && !owner.endsWith('__r') ? owner + '.' + field : field)
  }
}

function apexReferences(source: string, refs: References) {
  // Keep SELECT fields qualified even when multiple objects have a field of the same name.
  const code = source.replace(/\bSELECT\s+([^\[\]]+?)\s+FROM\s+(\w+)/gi,
    (_, fields: string, object: string) => {
      refs.add(object)
      return fields.split(',').map(f => {
        const field = f.trim()
        if (!/^\w+__c$/i.test(field)) return field
        refs.add(object + '.' + field)
        return ''
      }).join(',')
    })
  const types = new Map<string, string>()
  for (const [, type, variable] of code.matchAll(/\b([A-Z]\w*)\s+([a-z]\w*)\s*(?=[=;,:)]|$)/g)) {
    if (type && variable) {
      types.set(variable, type)
      refs.add(type)
    }
  }
  for (const [, name] of code.matchAll(/\b(?:new|extends|implements|from|trigger\s+\w+\s+on)\s+(\w+)/gi)) refs.add(name)
  for (const [, name] of code.matchAll(/\bFlow\.Interview\.(\w+)/gi)) refs.add(name)
  for (const [, name] of code.matchAll(/\b([A-Z]\w*)\s*\.\s*\w+\s*\(/g)) refs.add(name)
  for (const [, parent, field] of code.matchAll(/\b(?:(\w+)\s*\.\s*)?(\w+__(?:c|mdt|e|x|b))\b/gi)) {
    const owner = parent && (types.get(parent) ?? (/^[A-Z]/.test(parent) && !parent.endsWith('__r') ? parent : undefined))
    refs.add(owner ? owner + '.' + field : field)
  }
}

export function sourceReferences(source: string, refs: References, path: string) {
  if (path.endsWith('.html')) {
    for (const [, tag] of source.replace(/<!--[\s\S]*?(?:-->|$)/g, '').matchAll(/<c-([a-z][\w-]*)\b/g)) {
      refs.add(tag?.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()))
    }
    return
  }
  const js = /\.[jt]s$/.test(path)
  const code = codeOnly(source, refs, js)
  if (!js) apexReferences(code, refs)
}
