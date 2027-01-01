import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'

export type SfCommand = { executable: string; command: readonly string[]; flags: Readonly<Record<string, string>> }
export type HostedTool = { path: string; tool: string }

const execute = promisify(execFile)
const argument = z.union([z.string().max(4096).regex(/^[^-\0\r\n][^\0\r\n]*$/), z.boolean(), z.int()])
const envelope = z.object({ status: z.literal(0), result: z.json() })
const invalid = () => new NimbaError('BRIDGE_REGISTRATION', 'Check the registered Salesforce transport settings.')

export function sfCommand({ executable, command, flags }: SfCommand) {
  const words = [...command]
  const names = new Map(Object.entries(flags))
  if (!isAbsolute(executable) || !/^(sf(\.exe|\.js)?|run\.js)$/i.test(basename(executable))
    || !words.length || words.some(word => !/^[a-z][a-z0-9-]*$/.test(word))
    || [...names.values()].some(flag => !/^[a-z][a-z0-9-]+$/.test(flag)
      || /^(?:target|flags-dir|json|api-version|instance-url|username|access-token)/.test(flag))) throw invalid()
  return async (org: Org, raw: unknown, signal?: AbortSignal) => {
    const args = [...words, '--json', '--target-org=' + org.identity.username]
    const parsed = z.record(z.string(), argument).safeParse(raw)
    if (!parsed.success) throw new NimbaError('BRIDGE_INPUT', 'Invalid Salesforce CLI arguments.')
    for (const [key, value] of Object.entries(parsed.data)) {
      const flag = names.get(key)
      if (!flag) throw new NimbaError('BRIDGE_INPUT', 'This Salesforce CLI option is not registered.')
      if (value !== false) args.push('--' + flag + (value === true ? '' : '=' + value))
    }
    return org.whileAnotherProgramWrites('sf ' + words.join(' '), async () => {
      const script = executable.toLowerCase().endsWith('.js')
      try {
        const { stdout } = await execute(script ? process.execPath : executable, script ? [executable, ...args] : args, {
          cwd: tmpdir(), signal, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
          env: {
            HOME: homedir(), USERPROFILE: homedir(), SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA,
            PATH: [dirname(process.execPath), dirname(executable), '/usr/bin', '/bin'].join(delimiter),
            SF_AUTOUPDATE_DISABLE: 'true', SF_DISABLE_TELEMETRY: 'true', CI: 'true',
          },
        })
        return envelope.parse(JSON.parse(stdout)).result
      } catch {
        throwIfCancelled(signal)
        throw new NimbaError('BRIDGE_CLI', 'The Salesforce CLI command did not return a successful JSON result.')
      }
    })
  }
}

/** Stateless MCP over JSON. The org connection supplies both authentication and request guards. */
export function hostedTool({ path, tool }: HostedTool) {
  if (!/^\/services\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path) || !/^[\w.-]{1,128}$/.test(tool)) throw invalid()
  return async (org: Org, args: unknown, signal?: AbortSignal) => {
    const origin = new URL(org.connection.instanceUrl)
    const salesforce = origin.protocol === 'https:' && origin.hostname.endsWith('.salesforce.com') && !origin.port
    if (!salesforce && !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) throw invalid()
    const { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, InitializeResultSchema, CallToolResultSchema } =
      await import('@modelcontextprotocol/sdk/types.js')
    async function send(method: string, id?: number, params?: object, version?: string) {
      throwIfCancelled(signal)
      const reply = await org.connection.request({
        method: 'POST', url: origin.origin + path,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          ...version && { 'MCP-Protocol-Version': version } },
        body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
      })
      if (id !== undefined) return z.object({ jsonrpc: z.literal('2.0'), id: z.literal(id), result: z.json() }).parse(reply).result
    }
    try {
      const init = InitializeResultSchema.parse(await send('initialize', 1, {
        protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'nimba', version: '1' },
      }))
      if (!SUPPORTED_PROTOCOL_VERSIONS.includes(init.protocolVersion) || !init.capabilities.tools) throw invalid()
      await send('notifications/initialized', undefined, undefined, init.protocolVersion)
      const result = CallToolResultSchema.parse(await send('tools/call', 2, { name: tool, arguments: args }, init.protocolVersion))
      if (result.isError) throw invalid()
      return result
    } catch (error) {
      if (error instanceof NimbaError && error.code !== 'BRIDGE_REGISTRATION') throw error
      throwIfCancelled(signal)
      throw new NimbaError('BRIDGE_HOSTED', 'The Salesforce MCP server did not return a successful JSON tool result.')
    }
  }
}
