import { createHash } from 'node:crypto'
import type { VerificationReport } from './evidence.js'
import type { Excerpt } from './patch.js'

/** A CI candidate may only replace a compiler-reported identifier with one already in this class. */
export function identifierFix(source: Excerpt[], edits: Map<string, string>, evidence: VerificationReport['evidence']) {
  const hashes: Record<string, string> = {}
  for (const [path, content] of edits) {
    const original = source.find(file => file.path === path)?.text
    const allowed = original && evidence.some(fact => {
      if (fact.code !== 'DEPLOY_FAILED' || fact.location?.path !== path || !fact.location.line || !fact.missingSymbol) return false
      const lines = original.split('\n')
      const index = fact.location.line - 1
      const line = lines[index]
      if (!line) return false
      const symbol = new RegExp('\\b' + fact.missingSymbol + '\\b')
      if (!symbol.test(line)) return false
      for (const name of new Set(original.match(/[A-Za-z]\w*/g))) {
        if (name === fact.missingSymbol) continue
        lines[index] = line.replace(symbol, name)
        if (lines.join('\n') === content) return true
      }
      return false
    })
    if (!allowed) throw new Error('The proposal exceeds the scope of the compiler diagnostic.')
    hashes[path] = createHash('sha256').update(content.replaceAll('\r\n', '\n')).digest('hex')
  }
  return hashes
}
