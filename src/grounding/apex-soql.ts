import type { ApexParserRuleContext as Node, FieldNameContext, QueryContext, SubQueryContext } from '@apexdevtools/apex-parser'
import type { Api } from './apex-bindings.js'
import type { References } from './evidence.js'

type Query = QueryContext | SubQueryContext

function enclosing(node: Node, a: Api): Query | undefined {
  for (let next = node.parentCtx; next; next = next.parentCtx) {
    if (next instanceof a.QueryContext || next instanceof a.SubQueryContext) return next
  }
}

function owners(query: Query, a: Api) {
  const path: string[] = []
  let current = query
  while (current.parentCtx instanceof a.SelectEntryContext || current.parentCtx instanceof a.SubFieldEntryContext) {
    const parent = enclosing(current, a)
    if (!parent) break
    path.unshift(parent.fromNameList().fieldName(0).soqlId_list().at(-1)!.getText())
    current = parent
  }
  return path
}

export function relationship(refs: References, parts: string[], line: number, role = 'relationship') {
  // A relationship name is not necessarily the target object's API name.
  const reference = parts.join('.')
  if (reference.length > 512 || parts.length > 15) refs.incomplete = true
  else refs.add(reference, 'reads', line, 'Relationship', role)
}

export function soql(node: FieldNameContext, a: Api, refs: References) {
  const query = enclosing(node, a)
  if (!query) return
  const from = query.fromNameList()
  const source = from.fieldName(0).soqlId_list().at(-1)!.getText()
  const alias = from.soqlId_list()[0]?.getText()
  const parts = node.soqlId_list().map(id => id.getText())
  const line = node.start.line
  const path = owners(query, a)
  if (node.parentCtx === from) {
    if (path.length) relationship(refs, [...path, source], line, 'child-object')
    else if (parts.length > 1 || from.fieldName(0) !== node) relationship(refs, parts, line)
    else refs.add(source, 'reads', line, 'CustomObject')
    return
  }
  const first = parts[0]?.toLowerCase()
  if (parts.length > 1 && (first === source.toLowerCase() || first === alias?.toLowerCase())) parts.shift()
  if (path.length) relationship(refs, [...path, source, ...parts], line, 'child-query')
  else if (parts.length > 1) relationship(refs, [source, ...parts], line)
  else refs.add(source + '.' + parts[0], 'reads', line, 'CustomField')
}
