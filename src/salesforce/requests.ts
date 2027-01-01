import { PassThrough } from 'node:stream'
import { guardContextBase, runGuarded, type GuardContext, type GuardRegistry } from '@db-lyon/flowkit'
import { isLostConnection, repeat, wasNeverSent } from '../network.js'
import { enforce } from '../policy.js'

export type OrgKind = 'scratch' | 'sandbox' | 'production'
export type OrgIdentity = { orgId: string; username: string; kind: OrgKind }

/** One request to Salesforce, as a guard sees it before it is sent. */
export interface OrgRequest extends GuardContext {
  readonly org: OrgIdentity
  readonly method: string
  readonly path: string
  readonly writes: boolean
}

type HttpRequest = { method: string; url: string; body?: unknown }
export type HttpResponse = { statusCode: number; headers: Record<string, string>; body: string }
type Answer = Promise<HttpResponse> & { stream(): NodeJS.ReadWriteStream }
export type Transport = { httpRequest(request: HttpRequest, options?: object): Answer }
export type RequestGuards = GuardRegistry<OrgRequest, HttpResponse>

const soapReads = /<(?:\w+:)?(?:checkDeployStatus|checkRetrieveStatus|describeMetadata|listMetadata|readMetadata|retrieve|query|queryMore|getUserInfo)[\s>]/
function anonymousApex(path: string, body: unknown) {
  return /\/tooling\/executeAnonymous\/?$/i.test(path)
    || (/\/services\/Soap\//i.test(path) && typeof body === 'string' && /<(?:\w+:)?executeAnonymous[\s>]/.test(body))
}

/**
 * Whether a request can change the org. A request this cannot recognize counts as a write, so a
 * guard sees it. Anonymous Apex runs through a GET, and SOAP reads through a POST.
 */
export function writes({ method, url, body }: HttpRequest): boolean {
  if (/\/executeAnonymous\b/i.test(url)) return true
  if (/^(GET|HEAD)$/i.test(method)) return false
  return !(/\/services\/Soap\//.test(url) && typeof body === 'string' && soapReads.test(body))
}

/** Pass every request of a connection through `guards`. A guard that throws stops the request before it is sent. */
export function guardTransport(transport: Transport, org: OrgIdentity, guards: RequestGuards): Transport {
  return {
    httpRequest(request, options) {
      const about = { org, method: request.method.toUpperCase(), path: new URL(request.url).pathname, writes: writes(request) }
      // Org shells and custom tasks can call the Tooling API without running the RunApex task.
      if (anonymousApex(about.path, request.body)) enforce('apex')
      // jsforce would repeat every GET, PUT and DELETE, and anonymous Apex is a GET. It may repeat a read while Salesforce is busy.
      const retry = { methods: about.writes ? [] : ['GET', 'HEAD'], errorCodes: [] }
      // A lost answer to a write does not say whether Salesforce did it, so that write is not sent again.
      const answer = runGuarded({ ...guardContextBase(), ...about }, guards, () =>
        repeat(async () => await transport.httpRequest(request, { ...options, retry }), about.writes ? wasNeverSent : isLostConnection))
      // jsforce expects a promise that also offers the request stream. Nimba sends whole bodies.
      const stream = new PassThrough()
      void answer.then(() => stream.end(), () => stream.end())
      return Object.assign(answer, { stream: () => stream })
    },
  }
}
