import { lineNumbers, mask, type References } from './evidence.js'

function controller(source: string, refs: References, line: (offset: number) => number) {
  const tag = /<apex:(?:page|component)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i.exec(source)
  if (!tag) return
  let owner: string | undefined
  for (const attr of tag[0].matchAll(/\s([\w:-]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
    const key = attr[1]!.toLowerCase()
    const value = attr[2]!.slice(1, -1)
    const start = tag.index + attr.index + attr[0].length - value.length - 1
    if (key === 'extensions' && /^\s*\w+(?:\s*,\s*\w+)*\s*$/.test(value)) {
      for (const name of value.matchAll(/\w+/g)) {
        refs.add(name[0], 'calls', line(start + name.index), 'ApexClass', 'extension')
      }
    } else if (key === 'controller') {
      refs.add(value.trim(), 'calls', line(start + value.search(/\S/)), 'ApexClass', 'controller')
    } else if (key === 'standardcontroller' && /^\w+$/.test(value.trim())) {
      owner = value.trim()
      refs.add(owner, 'ui', line(start + value.search(/\S/)), 'CustomObject', 'standard-controller')
    }
  }
  return owner
}

function bindings(source: string, owner: string | undefined, refs: References, line: (offset: number) => number) {
  for (const expression of source.matchAll(/\{!((?:[^'"}{]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")*)\}/g)) {
    const code = expression[1]!.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, mask)
    const offset = expression.index + 2
    for (const match of code.matchAll(/\$ObjectType\.(\w+)\.Fields\.(\w+)|(?<![$\w])(\w+)\.(\w+)\b/gi)) {
      const parent = match[3]!
      const object = match[1] ?? (owner && parent.toLowerCase() === owner.toLowerCase() ? owner
        : /__c$/i.test(parent) ? parent : undefined)
      const field = match[2] ?? match[4]!
      if (!object && !/__c$/i.test(field)) continue
      refs.add(object ? object + '.' + field : field, 'ui', line(offset + match.index), 'CustomField', 'binding')
    }
    for (const match of code.matchAll(/\$(Page|Resource|Label)\.(?:c\.)?(\w+)\b/gi)) {
      const type = { page: 'ApexPage', resource: 'StaticResource', label: 'CustomLabel' }[match[1]!.toLowerCase()]
      refs.add(match[2], 'ui', line(offset + match.index), type, 'binding')
    }
  }
}

/** Visualforce permits HTML entities and unbound namespace prefixes, so XML parsing is unsuitable. */
export function visualforce(source: string, refs: References) {
  const line = lineNumbers(source)
  const markup = source.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, mask)
  const owner = controller(markup, refs, line)
  for (const tag of markup.matchAll(/<c:(\w+)(?=\s|\/?>)/gi)) {
    refs.add(tag[1], 'ui', line(tag.index), 'ApexComponent', 'component')
  }
  bindings(markup, owner, refs, line)
}
