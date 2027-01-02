import { metadata } from '../grounding/catalog.js'
import type { Neighbors } from '../grounding/query.js'
import { sensitiveSource } from '../services/redact.js'
import type { Failure } from './evidence.js'
import { cleanRevision } from './local-patch.js'
import { readExcerpts } from './patch.js'

const types = new Set(['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject', 'CustomField'])
const identifier = /^[A-Za-z]\w{0,79}(?:\.[A-Za-z]\w{0,79})?$/

function project(group: Neighbors, owner: string) {
  const examples = group.examples
    .filter(item => !item.ambiguous && item.package === owner && types.has(item.type)
      && identifier.test(item.name) && !sensitiveSource(item.name))
    .slice(0, 3).map(({ type, name }) => ({ type, name }))
  return { examples, truncated: examples.length < group.total }
}

/** One optional lexical lookup per repair. Keep the original facts intact for verification. */
export async function groundRepair(directory: string, head: string, facts: Failure['evidence'], signal: AbortSignal) {
  signal.throwIfAborted()
  const fact = facts.find(item => item.code === 'DEPLOY_FAILED' && item.location?.path.endsWith('.cls'))
  if (fact?.code !== 'DEPLOY_FAILED' || !fact.location) return facts
  const { path } = fact.location
  const name = /^force-app\/main\/default\/classes\/([A-Za-z]\w{0,79})\.cls$/.exec(path)?.[1]
  if (!name || sensitiveSource(name)) return facts
  try {
    await readExcerpts(directory, head, [fact.location])
    if (await cleanRevision(directory) !== head) return facts
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    const { items } = await metadata(directory, { query: name, type: 'ApexClass', limit: 3, context: true }, undefined, deadline)
    const target = items.find(item => item.name === name && item.paths.includes(path))
    if (!target?.references || !target.package) return facts
    const uses = project(target.references.uses, target.package)
    const usedBy = project(target.references.usedBy, target.package)
    if (!uses.examples.length && !usedBy.examples.length) return facts
    if (await cleanRevision(directory) !== head) return facts
    deadline.throwIfAborted()
    const localMetadata = { type: 'ApexClass', name, uses, usedBy }
    return facts.map(item => item === fact ? { ...item, localMetadata } : item)
  } catch {
    signal.throwIfAborted()
    return facts
  }
}
