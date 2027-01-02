import type { ApexParserRuleContext as Node, DotExpressionContext as Dot, ExpressionContext as Expr } from '@apexdevtools/apex-parser'
import { dynamic } from './apex-references.js'
import { endpoint } from './outbound.js'
import { relationship } from './apex-soql.js'
import { objectType, type Bindings } from './apex-bindings.js'
import type { References } from './evidence.js'

function element(type?: string) {
  return type?.replace(/^List<(\w+)>$|^Set<(\w+)>$|^Map<[^,]+,(\w+)>$/i, '$1$2$3').replace(/\[\]$/, '')
}

function resolve(node: Expr, scope: Bindings): string | undefined {
  const a = scope.api
  if (node instanceof a.NewExpressionContext) return node.creator().createdName()?.getText()
  if (node instanceof a.ArrayExpressionContext) return element(resolve(node.expression(0), scope))
  if (node instanceof a.DotExpressionContext && node.dotMethodCall()) {
    const method = node.dotMethodCall().anyId().getText().toLowerCase()
    if (method === 'get') return element(resolve(node.expression(), scope))
    if (method === 'values' && !node.dotMethodCall().expressionList()) {
      const map = resolve(node.expression(), scope)?.match(/^(?:System\.)?Map<[^,>]+,(\w+)>$/i)
      if (map) return 'List<' + map[1] + '>'
    }
  }
  const text = node.getText()
  if (/^Trigger\.(?:new|old)(?:Map)?$/i.test(text)) return scope.trigger
  if (/^this\.\w+$/i.test(text)) return scope.lookup(node, text.slice(5), true)
  return /^\w+$/.test(text) ? scope.lookup(node, text) : undefined
}

function write(expr: Expr | undefined, scope: Bindings, refs: References, operation: string) {
  const type = expr && element(resolve(expr, scope))
  if (expr && type && !scope.local(type)) refs.add(type, 'writes', expr.start.line, 'CustomObject', 'dml-' + operation.toLowerCase())
}

function call(node: Dot, scope: Bindings, refs: References) {
  const method = node.dotMethodCall()
  const name = method.anyId().getText()
  const text = node.expression().getText()
  const variable = resolve(node.expression(), scope)
  const receiver = variable && objectType(variable) ? 'SObject' : text
  const marker = dynamic.find(api => api.toLowerCase() === (receiver + '.' + name).toLowerCase())
  const first = method.expressionList()?.expression(0)
  if (/^setEndpoint$/i.test(name) && /^(?:System\.)?HttpRequest$/i.test(variable ?? '')) {
    const literal = first?.start.text
    const whole = !!first && first.start === first.stop
    endpoint(whole || first?.getText().startsWith((literal ?? '') + '+') ? literal : undefined,
      whole, method.start.line, refs)
    return
  }
  if (marker) {
    if (marker !== 'Database.getQueryLocator' || first?.start.text !== '[') refs.add(marker, 'dynamic', node.start.line)
    return
  }
  if (/^Database$/i.test(text) && /^(?:insert|upsert|update|delete|undelete|merge)$/i.test(name)) {
    write(first, scope, refs, name)
    return
  }
  const type = variable ?? (/^[A-Z]\w*$/.test(text) ? text : undefined)
  if (type && /^\w+$/.test(type) && !objectType(type) && !scope.local(type) && !/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(type)) {
    refs.add(type, 'calls', node.start.line, 'ApexClass')
  }
}

function field(node: Dot, scope: Bindings, refs: References) {
  const a = scope.api
  const parent = node.parentCtx
  if (parent instanceof a.DotExpressionContext && !parent.dotMethodCall()) return
  const line = node.anyId().start.line
  const text = node.getText()
  const token = /^(?:Schema\.)?(?:SObjectType\.(\w+)|(\w+)\.SObjectType)(?:\.fields\.(\w+))?$/i.exec(text)
  if (token) {
    const owner = token[1] ?? token[2]
    if (owner && !scope.local(owner)) refs.add(token[3] ? owner + '.' + token[3] : owner, 'schema', line, token[3] ? 'CustomField' : 'CustomObject')
    return
  }
  const field = node.anyId().getText()
  const receiver = node.expression()
  const type = resolve(receiver, scope)
  const kind = parent instanceof a.AssignExpressionContext && parent.expression(0) === node ? 'writes' : 'reads'
  if (type && objectType(type) && !/^SObject$/i.test(type)) {
    refs.add(type + '.' + field, kind, line, 'CustomField')
    return
  }
  const chain = text.split(/\??\./)
  const root = chain.shift()!
  const owner = scope.lookup(node, root) ?? root
  if (chain.length > 1 && objectType(owner)) {
    relationship(refs, [owner, ...chain], line)
  } else if (!type && objectType(root) && !scope.local(root)) {
    refs.add(root + '.' + field, kind, line, 'CustomField')
  } else if (/__c$/i.test(field)) {
    const known = !type && /^[A-Z]\w*$/.test(root) && !scope.local(root)
    refs.add(known ? root + '.' + field : field, kind, line, 'CustomField')
  }
}

function construct(node: Node, scope: Bindings, refs: References) {
  const a = scope.api
  if (!(node instanceof a.CreatorContext)) return
  const [type, second, flow] = node.createdName()?.getText().split('.') ?? []
  if (!type) return
  if (type.toLowerCase() === 'flow' && second?.toLowerCase() === 'interview' && flow) {
    refs.add(flow, 'calls', node.start.line, 'Flow')
  } else if (!scope.local(type)) {
    refs.add(type, objectType(type) ? 'schema' : 'calls', node.start.line, objectType(type) ? 'CustomObject' : undefined)
    const args = node.classCreatorRest()?.arguments().expressionList()?.expression_list() ?? []
    for (const arg of args) {
      if (!(arg instanceof a.AssignExpressionContext)) continue
      const left = arg.expression(0)
      if (/^\w+$/.test(left.getText())) refs.add(type + '.' + left.getText(), 'writes', left.start.line, 'CustomField')
    }
  }
}

export function expression(node: Node, scope: Bindings, refs: References) {
  const a = scope.api
  if (node instanceof a.DotExpressionContext) {
    if (node.dotMethodCall()) call(node, scope, refs)
    else field(node, scope, refs)
  } else if (node instanceof a.CreatorContext) construct(node, scope, refs)
  else if (node instanceof a.InsertStatementContext || node instanceof a.UpdateStatementContext ||
      node instanceof a.DeleteStatementContext || node instanceof a.UndeleteStatementContext || node instanceof a.UpsertStatementContext) {
    write(node.expression(), scope, refs, node.start.text)
  } else if (node instanceof a.MergeStatementContext) {
    for (const expr of node.expression_list()) write(expr, scope, refs, 'merge')
  }
}
