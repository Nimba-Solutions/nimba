import { DOMParser, XMLSerializer } from '@xmldom/xmldom'
import xpath, { type XPathEvaluationResult, type XPathFunctionContext } from 'xpath'
import { NimbaError } from '../errors.js'

const regularExpressions = 'http://exslt.org/regular-expressions'
const namespaces = { ns: 'http://soap.sforce.com/2006/04/metadata', re: regularExpressions }
const matches = (_: XPathFunctionContext, text: XPathEvaluationResult, pattern: XPathEvaluationResult) =>
  new RegExp(pattern.stringValue()).test(text.stringValue())
const functions = (name: string, namespace: string | null) =>
  namespace === regularExpressions && (name === 'match' || name === 'test') ? matches : undefined

/** A change to the text of an XML file that removes the elements an XPath selects. `ns:` stands for the metadata namespace. */
export function elementRemover(expression: string): (text: string) => string {
  const selector = attempt(() => xpath.parse(expression), `"${expression}" is not a valid XPath`)
  return text => {
    const document = attempt(() => new DOMParser().parseFromString(text, 'text/xml'), 'A file is not valid XML')
    if (!xpath.isNodeLike(document)) return text
    const selected = attempt(() => selector.select({ node: document, namespaces, functions }), `"${expression}" cannot select elements`)
    if (!selected.length) return text
    for (const node of selected) {
      const { parentNode: parent, nextSibling: next } = node
      // The line break after an element goes with it.
      if (xpath.isTextNode(next) && !next.data.trim()) parent?.removeChild(next)
      parent?.removeChild(node)
    }
    // Salesforce escapes quotes in text, and the serializer does not. The parser drops the last line break.
    return new XMLSerializer().serializeToString(document)
      .replace(/>[^<]+</g, between => between.replaceAll('"', '&quot;').replaceAll("'", '&apos;')) + text.slice(text.trimEnd().length)
  }
}

function attempt<T>(run: () => T, problem: string): T {
  try {
    return run()
  } catch (error) {
    throw new NimbaError('INVALID_XML', `${problem}: ${error instanceof Error ? error.message : error}`, { cause: error })
  }
}
