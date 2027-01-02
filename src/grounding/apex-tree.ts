import { createRequire } from 'node:module'
import type { ApexParserRuleContext as Node, TypeRefContext } from '@apexdevtools/apex-parser'
import type { References } from './evidence.js'
import { soql } from './apex-soql.js'
import { expression } from './apex-expression.js'
import { Bindings, objectType, type Api } from './apex-bindings.js'

const load = createRequire(import.meta.url)
let parser: Api | undefined

function typeReference(ctx: TypeRefContext, refs: References, scope: Bindings) {
  const names = ctx.typeName_list().map(t => t.start.text)
  const [first, second, flow] = names
  if (!first) return
  if (first.toLowerCase() === 'flow' && second?.toLowerCase() === 'interview' && flow) {
    refs.add(flow, 'calls', ctx.start.line, 'Flow')
  } else if (!scope.local(first)) {
    refs.add(first, 'schema', ctx.start.line, objectType(first) ? 'CustomObject' : undefined)
  }
}

/** Parse first so a syntax error cannot publish a partial tree or leak an offending token. */
export function apexTree(source: string, trigger: boolean, refs: References): boolean {
  const a: Api = parser ??= load('@apexdevtools/apex-parser')
  let root: Node
  try {
    const { parser } = a.ApexParserFactory.createLexerAndParser(source, a.ThrowingErrorListener.INSTANCE)
    root = trigger ? parser.triggerUnit() : parser.compilationUnit()
  } catch {
    return false
  }
  const bindings = new Bindings(a)
  const walk = (visit: (node: Node) => void) => {
    class Listener extends a.ApexParserBaseListener {
      override enterEveryRule(ctx: Node) { visit(ctx) }
    }
    a.ApexParseTreeWalker.DEFAULT.walk(new Listener(), root)
  }
  walk(node => bindings.bind(node))
  walk(node => {
    refs.test = bindings.test(node)
    if (node instanceof a.TriggerUnitContext) {
      for (const event of node.triggerCase_list()) {
        const role = event.getText().toLowerCase().replace(/^(before|after)/, '$1-')
        refs.add(bindings.trigger, 'schema', event.start.line, 'CustomObject', role)
      }
    } else if (node instanceof a.TypeRefContext) typeReference(node, refs, bindings)
    else if (node instanceof a.FieldNameContext) soql(node, a, refs)
    else expression(node, bindings, refs)
  })
  return true
}
