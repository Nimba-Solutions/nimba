import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Connection } from '@jsforce/jsforce-node'
import type { Connection as CoreConnection } from '@salesforce/core'
import type { RequestGuard } from '../src/salesforce/guards.js'
import { Org } from '../src/salesforce/org.js'
import type { OrgKind } from '../src/salesforce/requests.js'

/** `ids` are the records that a request deletes. */
export type Received = { method: string; path: string; soql?: string; apex?: string; ids?: string[]; body?: any }
/** A `Response` sets the status, and undefined drops the connection. */
type Reply = (request: Received) => unknown

/**
 * What an org answers about the record that holds it for one install, as a scratch org did on 2026-12-24.
 * Undefined for any other request.
 */
export function lockAnswers() {
  const refuse = (errorCode: string) => Response.json([{ errorCode, message: errorCode }], { status: 400 })
  const state: { held?: { Id: string; SystemModstamp: string }; taken: number } = { taken: 0 }
  return Object.assign(state, {
    answer({ method, path, soql }: Received): unknown {
      if (soql?.includes('FROM MetadataContainer')) return records(...state.held ? [state.held] : [])
      if (!path.includes('/tooling/sobjects/MetadataContainer')) return undefined
      const named = path.endsWith(`/${state.held?.Id}`)
      if (method === 'POST') {
        if (state.held) return refuse('DUPLICATE_VALUE')
        state.held = { Id: `1dc${++state.taken}`, SystemModstamp: '0' }
        return { id: state.held.Id, success: true, errors: [] }
      }
      if (!named) return refuse(method === 'DELETE' ? 'INVALID_CROSS_REFERENCE_KEY' : 'INVALID_ID_FIELD')
      state.held = method === 'DELETE' ? undefined : { ...state.held!, SystemModstamp: String(Number(state.held!.SystemModstamp) + 1) }
      return new Response(null, { status: 204 })
    },
  })
}

/**
 * An org whose requests go over HTTP to a local server that answers with `reply`. It proves what Nimba sends, not what
 * Salesforce does. `received` leaves out the requests about `lock`.
 */
export async function localOrg(reply: Reply, { kind = 'scratch', namespace = null, guards = [], lock = lockAnswers() }:
  { kind?: OrgKind; namespace?: string | null; guards?: RequestGuard[]; lock?: ReturnType<typeof lockAnswers> } = {}) {
  const received: Received[] = []
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const url = new URL(request.url!, 'http://localhost')
    const soql = url.searchParams.get('q') ?? undefined
    const apex = url.searchParams.get('anonymousBody') ?? undefined
    const ids = url.searchParams.get('ids')?.split(',')
    const seen: Received = { method: request.method!, path: url.pathname, ...soql && { soql }, ...apex && { apex }, ...ids && { ids }, ...text && { body: /json/.test(request.headers['content-type'] ?? 'json') ? JSON.parse(text) : text } }
    const aboutLock = lock.answer(seen)
    if (!aboutLock) received.push(seen)
    const answer = aboutLock ?? reply(seen)
    if (answer === undefined) return void response.socket!.destroy()
    if (answer instanceof Response) return void response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text())
    const xml = typeof answer === 'string' && answer.startsWith('<')
    response.setHeader('content-type', xml ? 'text/xml' : 'application/json')
    response.end(xml ? answer : JSON.stringify(answer))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  const instanceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const connection = new Connection({ instanceUrl, accessToken: 'token', version: '64.0', maxRequest: 1 })
  // Only the connection of @salesforce/core has this.
  Object.assign(connection, { getApiVersion: () => connection.version })
  const org = Org.over(connection as unknown as CoreConnection, { orgId: '00D000000000001', username: 'admin@example.com', kind }, namespace, guards)
  return { org, received, close: () => new Promise(done => { server.closeAllConnections(); server.close(done) }) }
}

/** What a query answers when it matches these rows. */
export const records = (...rows: object[]) => ({ totalSize: rows.length, done: true, records: rows })
