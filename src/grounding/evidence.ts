import { sensitiveSource } from '../services/redact.js'

export const kinds = ['contains', 'schema', 'calls', 'reads', 'writes', 'access', 'ui', 'test', 'dynamic'] as const
export type Evidence = { reference: string; kind: typeof kinds[number]; line: number; targetType?: string }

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

export class References {
  private readonly facts = new Map<string, Evidence>()
  test = false

  add(reference: string | undefined, kind: Evidence['kind'], line: number, targetType?: string) {
    if (!reference || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*){0,2}$/.test(reference) || sensitiveSource(reference)) return
    if (kind !== 'dynamic' && reference.includes('.')) {
      this.add(reference.split('.')[0], kind, line, 'CustomObject')
    }
    if (this.test && kind !== 'dynamic') kind = 'test'
    this.facts.set([reference, kind, line, targetType].join(':'), { reference, kind, line, ...targetType && { targetType } })
  }

  result(self: string) {
    const evidence = [...this.facts.values()].filter(e => e.reference !== self).sort((a, b) => a.line - b.line)
    const references = [...new Set(evidence.filter(e => e.kind !== 'dynamic').map(e => e.reference))].sort()
    return { references, evidence }
  }
}
