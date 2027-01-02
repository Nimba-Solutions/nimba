import { lineNumbers, mask, type References } from './evidence.js'
import { apexReferences } from './apex-references.js'
import { apexTree } from './apex-tree.js'

function modulePath(value: string, refs: References, line: number) {
  const match = /^@salesforce\/(schema|apex|label|customPermission|resourceUrl)\/(\w+)(?:\.(\w+))?$/.exec(value)
  if (match) {
    const [, kind, name, field] = match
    if (kind === 'schema') refs.add(field ? name + '.' + field : name, 'schema', line, field ? 'CustomField' : 'CustomObject')
    else if (kind === 'apex') refs.add(name, 'calls', line, 'ApexClass')
    else if (kind === 'customPermission') refs.add(name, 'access', line, 'CustomPermission')
    else refs.add(kind === 'label' ? field : name, 'ui', line, kind === 'label' ? 'CustomLabel' : 'StaticResource')
  } else if (/^c\/\w+$/.test(value)) refs.add(value.slice(2), 'ui', line, 'LightningComponentBundle')
}

// Mask comments and string literals without moving any offsets or line breaks.
function codeOnly(source: string, imported?: (value: string, index: number) => void) {
  const ignored = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|'(?:\\[\s\S]|[^'\\])*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)/g
  return source.replace(ignored, (token: string, index: number) => {
    if (imported && /^['"]/.test(token) && /\b(?:from|import)\s*$/.test(source.slice(Math.max(0, index - 80), index))) {
      imported(token.slice(1, -1), index)
    }
    return mask(token)
  })
}

export function formulaReferences(source: string, refs: References, first: number, object?: string) {
  const code = codeOnly(source)
  const line = lineNumbers(source, first)
  for (const match of code.matchAll(/\b(?:(\w+)\.)?(\w+__c)\b/gi)) {
    const [, parent, field] = match
    const owner = parent === 'Record' || parent === 'Record__Prior' ? object : parent ?? object
    refs.add(owner && !owner.endsWith('__r') ? owner + '.' + field : field, 'reads', line(match.index), 'CustomField')
  }
}

export function sourceReferences(source: string, refs: References, path: string) {
  const line = lineNumbers(source)
  if (path.endsWith('.html')) {
    const template = source.replace(/<!--[\s\S]*?(?:-->|$)/g, mask)
    for (const match of template.matchAll(/<c-([a-z][\w-]*)\b/g)) {
      refs.add(match[1]?.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()), 'ui', line(match.index), 'LightningComponentBundle')
    }
    return
  }
  if (/\.[jt]s$/.test(path)) {
    const code = codeOnly(source, (value, index) => modulePath(value, refs, line(index)))
    for (const match of code.matchAll(/\bimport\s*\(/g)) refs.add('import', 'dynamic', line(match.index))
  } else if (!apexTree(source, path.endsWith('.trigger'), refs)) {
    refs.incomplete = true
    apexReferences(codeOnly(source), refs, line)
  }
}
