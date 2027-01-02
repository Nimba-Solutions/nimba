import { sensitiveSource } from '../services/redact.js'

export const kinds = ['contains', 'schema', 'calls', 'reads', 'writes', 'access', 'ui', 'test', 'dynamic'] as const
export type Evidence = {
  reference: string; kind: typeof kinds[number]; line: number; targetType?: string; role?: string
  relationshipPath?: string
}

export function lineNumbers(source: string, first = 1) {
  const starts = [0]
  for (const m of source.matchAll(/\r\n?|\n/g)) starts.push(m.index + m[0].length)
  return (offset: number) => {
    let lo = 0, hi = starts.length
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (starts[mid]! <= offset) lo = mid
      else hi = mid
    }
    return first + lo
  }
}

export const mask = (text: string) => text.replace(/[^\n\r]/g, ' ')

export function validReference(value: string, targetType?: string) {
  if (value.length > 512 || sensitiveSource(value)) return false
  if (targetType === 'Relationship') return /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*){0,14}$/.test(value)
  if (targetType && ['Report', 'Dashboard', 'Document', 'EmailTemplate'].includes(targetType)) {
    return /^[\w-]+(?:\/[\w-]+)*$/.test(value)
  }
  return /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*){0,2}$/.test(value)
}

export class References {
  private readonly facts = new Map<string, Evidence>()
  test = false
  incomplete = false

  add(reference: string | undefined, kind: Evidence['kind'], line: number, targetType?: string, role?: string) {
    if (!reference || !validReference(reference, targetType)) return
    if (kind !== 'dynamic' && !['Relationship', 'ExternalServiceRegistration', 'WorkflowOutboundMessage'].includes(targetType ?? '') && reference.includes('.')) {
      this.add(reference.split('.')[0], kind, line, 'CustomObject')
    }
    if (this.test && kind !== 'dynamic') kind = 'test'
    this.facts.set([reference, kind, line, targetType, role].join(':'), {
      reference, kind, line, ...targetType && { targetType }, ...role && { role },
    })
  }

  result(self: string, type?: string) {
    const evidence = [...this.facts.values()].filter(e => e.reference !== self ||
      (type && e.targetType && type !== e.targetType)).sort((a, b) => a.line - b.line)
    const references = [...new Set(evidence.filter(e => e.kind !== 'dynamic').map(e => e.reference))].sort()
    return { references, evidence, ...this.incomplete && { incomplete: true } }
  }
}
