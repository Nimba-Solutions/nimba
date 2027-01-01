import { discoverProviderTools, guardContextBase, providerToolDigest, runGuarded } from '@db-lyon/flowkit'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from './guards.js'
import { readGroundingToken, verifyGroundingUser } from './grounding-auth.js'
import type { OrgIdentity, RequestGuards } from './requests.js'

const text = z.string().trim().min(1).max(4096)
const identifier = z.string().min(1).max(2048)
export const groundingInputs = {
  describe_metadata: z.strictObject({ metadataType: text.optional() }),
  search_metadata: z.strictObject({
    query: text, metadataType: text, metadataSubTypes: z.array(text).min(1).max(100).optional(),
    parentIdentifier: identifier.optional(),
    propertyFilters: z.array(z.strictObject({ property: text, values: z.array(text).min(1).max(100) })).max(50).optional(),
  }),
  query_metadata: z.union([
    z.strictObject({ metadataIdentifiers: z.array(identifier).min(1).max(50) }),
    z.strictObject({ parentIdentifiers: z.array(identifier).min(1).max(10) }),
  ]),
}
const names = z.object(groundingInputs).keyof()
export const groundingConfig = z.strictObject({
  orgId: z.string().regex(/^00D[a-zA-Z0-9]{12}([a-zA-Z0-9]{3})?$/),
  username: z.string().min(1).max(256),
  tools: z.partialRecord(names, z.string().regex(/^[a-f0-9]{64}$/)),
})
export type GroundingConfig = z.infer<typeof groundingConfig>
export type GroundingCall = { config: GroundingConfig; tool: z.infer<typeof names>; input: unknown }

function invalid() {
  return new NimbaError('GROUNDING_INPUT', 'Use the registered metadata action schema and identifiers from this org.')
}

function changed() {
  return new NimbaError('GROUNDING_CONTRACT', 'Metadata Grounding tools changed. Run nimba action discover --org <alias> and review the new contracts.')
}

function checkCall(org: OrgIdentity, { config, tool, input }: GroundingCall) {
  if (config.orgId !== org.orgId || config.username !== org.username) {
    throw new NimbaError('GROUNDING_TARGET', 'Choose the org and user registered for Metadata Grounding.')
  }
  const parsed = groundingInputs[names.parse(tool)].safeParse(input)
  if (!parsed.success || !config.tools[tool]) throw invalid()
  const value = parsed.data
  const ids = 'metadataIdentifiers' in value ? value.metadataIdentifiers : 'parentIdentifiers' in value
    ? value.parentIdentifiers : 'parentIdentifier' in value && value.parentIdentifier ? [value.parentIdentifier] : []
  if (ids.some(id => typeof id !== 'string' || !id.startsWith(org.orgId + '::') || id.length === org.orgId.length + 2)) throw invalid()
  return value
}

async function catalog(client: Client, signal: AbortSignal) {
  const { ListToolsResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const all = await discoverProviderTools(cursor =>
    client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { signal }), signal)
  const tools = all.filter(t => names.safeParse(t.name).success)
  if (!tools.length || tools.some(t => t.annotations?.readOnlyHint === false || t.annotations?.destructiveHint)) throw changed()
  return tools
}

async function execute(client: Client, tool: Tool, args: Record<string, unknown>, signal: AbortSignal) {
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv')
  const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const validator = new AjvJsonSchemaValidator()
  if (!validator.getValidator(tool.inputSchema)(args).valid) throw invalid()
  const result = await client.request({ method: 'tools/call', params: { name: tool.name, arguments: args } },
    CallToolResultSchema, { signal })
  if (result.isError || (tool.outputSchema && !validator.getValidator(tool.outputSchema)(result.structuredContent).valid)) {
    throw new NimbaError('GROUNDING_RESULT', 'Salesforce rejected the metadata request or returned an invalid result.')
  }
  return z.json().parse(result)
}

function guarded(org: OrgIdentity, guards: RequestGuards, signal: AbortSignal) {
  return async (url: URL, init: RequestInit) => {
    const about = { org, method: init.method ?? 'GET', path: url.pathname, writes: false }
    const replies: Response[] = []
    await runGuarded({ ...guardContextBase(), ...about }, guards, async () => {
      signal.throwIfAborted()
      const response = await fetch(url, { ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal })
      if (response.redirected) throw changed()
      let bytes = 0
      const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          bytes += chunk.byteLength
          if (bytes > 4 * 1024 * 1024) throw new Error('Response too large')
          stream.enqueue(chunk)
        },
      }))
      replies.push(new Response(body, { status: response.status, headers: response.headers }))
      return { statusCode: response.status, body: '', headers: {} }
    })
    return replies[0]!
  }
}

function registration(org: OrgIdentity, tools: Tool[]) {
  const pins = Object.fromEntries(tools.map(tool => [tool.name, providerToolDigest(tool)]))
  return { metadataGrounding: { orgId: org.orgId, username: org.username, tools: pins }, contracts: tools }
}

type Connection = { org: OrgIdentity; instance: string; guards: RequestGuards }

export function grounding(connection: Connection, directory: string, tokenPath: string, cancel?: AbortSignal): Promise<ReturnType<typeof registration>>
export function grounding(connection: Connection, directory: string, tokenPath: string, cancel: AbortSignal | undefined, call: GroundingCall): ReturnType<typeof execute>
export async function grounding({ org, instance, guards }: Connection, directory: string, tokenPath: string,
  cancel?: AbortSignal, call?: GroundingCall) {
  throwIfCancelled(cancel)
  const args = call && checkCall(org, call)
  const timeout = AbortSignal.timeout(60_000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  const token = await readGroundingToken(directory, tokenPath)
  const request = guarded(org, guards, signal)
  const route = org.kind === 'production' ? '' : 'sandbox/'
  const endpoint = new URL('https://api.salesforce.com/platform/mcp/v1/' + route + 'platform/sf-metadata-grounding')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const client = new Client({ name: 'nimba', version: '1' })
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      // No optional event stream or server-initiated work for these three reads.
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      if (String(url) !== endpoint.href || init?.method !== 'POST') throw changed()
      const headers = new Headers(init.headers)
      headers.set('Authorization', 'Bearer ' + token)
      return request(endpoint, { ...init, headers })
    },
  })
  try {
    await verifyGroundingUser(org, instance, token, request)
    await client.connect(transport, { signal })
    const tools = await catalog(client, signal)
    const secret = JSON.stringify(token).slice(1, -1)
    if (JSON.stringify(tools).includes(secret)) throw changed()
    if (!call || !args) return registration(org, tools)
    const tool = tools.find(candidate => candidate.name === call.tool)
    if (!tool || providerToolDigest(tool) !== call.config.tools[call.tool]) throw changed()
    const result = await execute(client, tool, args, signal)
    if (JSON.stringify(result).includes(secret)) throw new NimbaError('GROUNDING_RESULT', 'Salesforce returned credential material.')
    return result
  } catch (error) {
    throwIfCancelled(cancel)
    if (error instanceof NimbaError) throw error
    throw new NimbaError('GROUNDING_SERVICE', 'Metadata Grounding failed. Check the registered agent, access token and server permissions.')
  } finally {
    await client.close()
  }
}
