import { parseFragment } from 'parse5'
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
export function codeOnly(source: string, imported?: (value: string, index: number) => void) {
  const ignored = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|'(?:\\[\s\S]|[^'\\])*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)/g
  return source.replace(ignored, (token: string, index: number) => {
    if (imported && /^['"]/.test(token) && /\b(?:from|import)\s*$/.test(source.slice(Math.max(0, index - 80), index))) {
      imported(token.slice(1, -1), index)
    }
    return mask(token)
  })
}

function templateReferences(source: string, refs: References) {
  const stack = parseFragment(source, { sourceCodeLocationInfo: true }).childNodes.slice().reverse()
  while (stack.length) {
    const node = stack.pop()!
    if (!('tagName' in node)) continue
    const children = 'content' in node ? node.content.childNodes : node.childNodes
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
    const location = node.sourceCodeLocation
    if (!location) continue
    if (/^c-[a-z][\w-]*$/.test(node.tagName)) {
      const name = node.tagName.slice(2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
      refs.add(name, 'ui', location.startLine, 'LightningComponentBundle')
    }
    if (node.tagName !== 'lightning-flow') continue
    const attr = node.attrs.find(item => item.name === 'flow-api-name')
    if (!attr) continue
    const line = location.attrs?.[attr.name]?.startLine ?? location.startLine
    if (/^\w+$/.test(attr.value)) refs.add(attr.value, 'calls', line, 'Flow', 'screen')
    else refs.add('lightningFlow', 'dynamic', line, 'Flow', 'screen')
  }
}

export function sourceReferences(source: string, refs: References, path: string) {
  const line = lineNumbers(source)
  if (path.endsWith('.html')) {
    return templateReferences(source, refs)
  }
  if (/\.[jt]s$/.test(path)) {
    const code = codeOnly(source, (value, index) => modulePath(value, refs, line(index)))
    for (const match of code.matchAll(/\bimport\s*\(/g)) refs.add('import', 'dynamic', line(match.index))
  } else if (!apexTree(source, path.endsWith('.trigger'), refs)) {
    refs.incomplete = true
    apexReferences(codeOnly(source), refs, line)
  }
}
