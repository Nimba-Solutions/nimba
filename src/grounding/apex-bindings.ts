import type { ApexParserRuleContext as Node } from '@apexdevtools/apex-parser'
import { isApexBuiltin } from './apex-references.js'

export type Api = typeof import('@apexdevtools/apex-parser')

// Call with literals and comments masked. Test factories often carry @IsTest on
// the class alone and must remain traversable without being selected as tests.
export function isTestClass(code: string) {
  for (const [header] of code.matchAll(/[^{};]+/g)) {
    if (/\bvoid\s+\w+\s*\(\s*\)\s*$/i.test(header) &&
      /(?:@\s*(?:isTest|integrationTest)|\btestMethod)\b/i.test(header)) return true
  }
  return false
}

export function objectType(name: string) {
  return /__(?:c|mdt|x|e|b)$/i.test(name) ||
    /^(?:SObject|Account|Contact|Lead|Opportunity|Case|User|Contract|Campaign|Task|Event|Product2|Order|Asset|Pricebook2|RecordType|Group)$/i.test(name)
}

function container(a: Api, node: Node) {
  return node instanceof a.BlockContext || node instanceof a.ClassBodyContext || node instanceof a.ForStatementContext ||
    node instanceof a.MethodDeclarationContext || node instanceof a.ConstructorDeclarationContext ||
    node instanceof a.CatchClauseContext || node instanceof a.TriggerUnitContext
}

export class Bindings {
  private readonly scopes = new Map<Node, Map<string, { type: string; start: number }>>()
  private readonly locals = new Set<string>()
  private readonly tests = new Set<Node>()
  trigger?: string

  constructor(readonly api: Api) {}

  local(name: string) {
    return isApexBuiltin(name) || this.locals.has(name.toLowerCase())
  }

  private declare(node: Node, name: string, type: string) {
    let owner = node
    while (!container(this.api, owner) && owner.parentCtx) owner = owner.parentCtx
    const variables = this.scopes.get(owner) ?? new Map()
    variables.set(name.toLowerCase(), { type, start: owner instanceof this.api.ClassBodyContext ? 0 : node.start.start })
    this.scopes.set(owner, variables)
  }

  lookup(node: Node, name: string, member = false): string | undefined {
    for (let ctx: Node | undefined = node; ctx; ctx = ctx.parentCtx) {
      if (member && !(ctx instanceof this.api.ClassBodyContext)) continue
      const found = this.scopes.get(ctx)?.get(name.toLowerCase())
      if (found && found.start <= node.start.start) return found.type
    }
  }

  test(node: Node) {
    if (!this.tests.size) return false
    for (let ctx: Node | undefined = node; ctx; ctx = ctx.parentCtx) if (this.tests.has(ctx)) return true
    return false
  }

  bind(node: Node) {
    const a = this.api
    if (node instanceof a.ClassDeclarationContext || node instanceof a.InterfaceDeclarationContext || node instanceof a.EnumDeclarationContext) {
      this.locals.add(node.id().getText().toLowerCase())
    } else if (node instanceof a.FieldDeclarationContext || node instanceof a.LocalVariableDeclarationContext) {
      for (const variable of node.variableDeclarators().variableDeclarator_list()) {
        this.declare(node, variable.id().getText(), node.typeRef().getText())
      }
    } else if (node instanceof a.FormalParameterContext || node instanceof a.EnhancedForControlContext || node instanceof a.PropertyDeclarationContext) {
      this.declare(node, node.id().getText(), node.typeRef().getText())
    } else if (node instanceof a.CatchClauseContext) {
      this.declare(node, node.id().getText(), node.qualifiedName().getText())
    } else if (node instanceof a.TriggerUnitContext) {
      this.trigger = node.id(1).getText()
    } else if (node instanceof a.ModifierContext && node.parentCtx && /^(?:@istest\b|testmethod$)/i.test(node.getText())) {
      this.tests.add(node.parentCtx)
    }
  }
}
