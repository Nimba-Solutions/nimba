import { mask, type References } from './evidence.js'

type Line = (offset: number) => number
const custom = /__(?:c|mdt|x|e|b)$/i
const builtin = new Set(`
  String Integer Long Double Decimal Boolean Date DateTime Time Blob Object Id SObject Set Map List Test System
  Database Schema JSON Math Type Trigger Limits UserInfo ApexPages Flow Exception Security Crypto EncodingUtil
  LoggingLevel Http HttpRequest HttpResponse RestContext URL Void Assert Search Messaging Pattern Matcher EventBus
  PageReference RestRequest RestResponse Queueable QueueableContext Schedulable SchedulableContext Iterable Iterator
  JSONGenerator JSONParser SObjectType SObjectField DescribeFieldResult DescribeSObjectResult DisplayType FieldSet
  FieldSetMember RecordTypeInfo ChildRelationship PicklistEntry SaveResult DeleteResult UpsertResult Error Savepoint
  QueryLocator Batchable BatchableContext Stateful AggregateResult AccessLevel AccessType DmlException QueryException
  AuraHandledException HttpCalloutMock XmlStreamReader XmlStreamWriter Dom TimeZone Auth ConnectApi Site Cache
  Continuation SObjectAccessDecision UserManagement Approval QuickAction Reports AsyncException Callable Comparable
  Comparator
`.trim().toLowerCase().split(/\s+/))

export function isApexBuiltin(name: string): boolean {
  return builtin.has(name.toLowerCase())
}

type Scope = { types: Map<string, string>; local: (name: string) => boolean }

function scopeOf(code: string): Scope {
  const locals = new Set<string>()
  for (const match of code.matchAll(/\b(?:class|enum|interface)\s+(\w+)/gi)) locals.add(match[1]!.toLowerCase())
  return { types: new Map(), local: name => isApexBuiltin(name) || locals.has(name.toLowerCase()) }
}
export const dynamic = [
  'HttpRequest.setEndpoint', 'Flow.externalService', 'Flow.outboundMessage',
  'Database.query', 'Database.queryWithBinds', 'Database.countQuery', 'Database.countQueryWithBinds',
  'Database.getQueryLocator', 'Database.getQueryLocatorWithBinds', 'Search.query', 'Type.forName',
  'Schema.getGlobalDescribe', 'Schema.describeSObjects', 'Flow.Interview.createInterview', 'import',
  'SObject.get', 'SObject.put', 'SObject.getSObject', 'SObject.getSObjects', 'SObject.putSObject',
]

function queries(source: string, refs: References, line: Line) {
  return source.replace(/\[\s*SELECT\b[^\[\]]*?\bFROM\s+(\w+)[^\[\]]*\]/gi,
    (query: string, object: string, offset: number) => {
      const from = /\bFROM\s+\w+/i.exec(query)!
      refs.add(object, 'reads', line(offset + from.index + from[0].length - object.length), 'CustomObject')
      for (const m of query.matchAll(/\b(?:(\w+)\.)?(\w+__c)\b/gi)) {
        if (m.index >= from.index && m.index < from.index + from[0].length) continue
        if (query[m.index - 1] === ':') continue
        refs.add(m[1] ? m[2] : object + '.' + m[2], 'reads', line(offset + m.index), 'CustomField')
      }
      return mask(query)
    })
}

function calls(code: string, refs: References, line: Line, { types, local }: Scope) {
  for (const match of code.matchAll(/\b((?:Flow\s*\.\s*)?\w+)\s*\.\s*(\w+)\s*\(/gi)) {
    const parent = match[1]!.replace(/\s/g, '')
    const variable = types.get(parent.toLowerCase())
    const record = variable && (/^(?:SObject|Account|Contact|Lead|Opportunity|Case|User)$/i.test(variable) || custom.test(variable))
    const method = (record ? 'SObject' : parent) + '.' + match[2]
    const marker = dynamic.find(api => api.toLowerCase() === method.toLowerCase())
    if (marker) {
      if (!/^Database\.getQueryLocator$/i.test(marker) || !/^\s*\[/.test(code.slice(match.index + match[0].length))) {
        refs.add(marker, 'dynamic', line(match.index))
      }
      continue
    }
    if (parent.toLowerCase() === 'flow.interview') {
      refs.add(match[2], 'calls', line(match.index), 'Flow')
      continue
    }
    if (variable && /^(?:get|put|getSObject|getSObjects|getSObjectType|clone|addError|equals|hashCode|toString)$/i.test(match[2]!)) continue
    const type = variable ?? (/^[A-Z]/.test(parent) && !/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(parent) ? parent : '')
    if (type && !local(type) && !custom.test(type)) refs.add(type, 'calls', line(match.index), 'ApexClass')
  }
}

function declarations(code: string, refs: References, line: Line, { types, local }: Scope) {
  for (const m of code.matchAll(/\b(List|Map|Set)\s*<[^;{}()]+>\s+(\w+)\s*(?=[=;,:){])/gi)) {
    types.set(m[2]!.toLowerCase(), m[1]!)
  }
  for (const m of code.matchAll(/\b([A-Z]\w*)(\[\])?\s+(\w+)\s*(?=[=;,:){]|$)/g)) {
    const type = m[1]!
    if (/^(?:return|throw|new|insert|update|upsert|delete|undelete|merge|class|interface|enum|extends|implements|on|else|when)$/i.test(type)) continue
    types.set(m[3]!.toLowerCase(), m[2] ? 'List' : type)
    if (!local(type)) refs.add(type, 'schema', line(m.index), custom.test(type) ? 'CustomObject' : undefined)
  }
  for (const m of code.matchAll(/\b(new|extends|implements|trigger\s+\w+\s+on)\s+(\w+)/gi)) {
    const name = m[2]!
    if (local(name)) continue
    const object = custom.test(name) || /^trigger/i.test(m[1]!)
    refs.add(name, object ? 'schema' : 'calls', line(m.index + m[0].length - name.length), object ? 'CustomObject' : undefined)
  }
  for (const m of code.matchAll(/\b(?:insert|update|upsert|delete|undelete|merge)(?:\s*\(\s*|\s+)(?:new\s+)?(\w+)/gi)) {
    const type = types.get(m[1]!.toLowerCase()) ?? (custom.test(m[1]!) ? m[1] : undefined)
    if (type && !local(type)) refs.add(type, 'writes', line(m.index), 'CustomObject')
  }
}

function constructors(code: string, refs: References, line: Line, scope: Scope) {
  return code.replace(/\bnew\s+(\w+)\s*\(([^()]*)\)/gi, (full: string, type: string, args: string, offset: number) => {
    if (scope.local(type)) return full
    const start = full.indexOf('(') + 1
    return full.slice(0, start) + args.replace(/\b\w+__c\b(?=\s*=(?!=))/gi, (field: string, index: number) => {
      refs.add(type + '.' + field, 'writes', line(offset + start + index), 'CustomField')
      return mask(field)
    }) + ')'
  })
}

function schemaTokens(code: string, refs: References, line: Line) {
  return code.replace(/\b(?:Schema\.)?(?:SObjectType\.(\w+)|(\w+)\.SObjectType)\b(?:\.fields\.(\w+))?/gi,
    (text: string, prefix: string, suffix: string, field: string, offset: number) => {
      const name = prefix ?? suffix
      if (!isApexBuiltin(name)) {
        refs.add(field ? name + '.' + field : name, 'schema', line(offset), field ? 'CustomField' : 'CustomObject')
      }
      return mask(text)
    })
}

export function apexReferences(source: string, refs: References, line: Line) {
  refs.test = /@isTest\b|\btestMethod\b/i.test(source)
  const scope = scopeOf(source)
  const code = constructors(schemaTokens(queries(source, refs, line), refs, line), refs, line, scope)
  declarations(code, refs, line, scope)
  calls(source, refs, line, scope)
  for (const m of code.matchAll(/\b(?:(\w+)\s*\.\s*)?(\w+__(?:c|mdt|e|x|b))\b/gi)) {
    const [, parent, field] = m
    const type = parent && (scope.types.get(parent.toLowerCase()) ?? (/^[A-Z]/.test(parent) && !parent.endsWith('__r') ? parent : undefined))
    const owner = type && !scope.local(type) ? type : undefined
    const end = m.index + m[0].length
    if (!parent && (/^\s*(?:\w+\b|\(|\.)/.test(code.slice(end)) || /\b(?:on|new)\s+$/i.test(code.slice(Math.max(0, m.index - 64), m.index)))) continue
    const write = /^\s*(?:=(?!=|>)|[-+*/]=|\+\+|--)/.test(code.slice(end))
    refs.add(owner ? owner + '.' + field : field, write ? 'writes' : 'reads', line(end - field!.length), parent ? 'CustomField' : undefined)
  }
}
