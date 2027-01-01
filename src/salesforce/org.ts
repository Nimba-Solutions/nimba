import { AsyncLocalStorage } from 'node:async_hooks'
import { mutationGuard } from './mutations.js'
import { guardContextBase, GuardRegistry, runGuarded } from '@db-lyon/flowkit'
import type { Connection } from '@salesforce/core'
import { enforce } from '../policy.js'
import type { RequestGuard } from './guards.js'
import { OrgSessions } from './sessions.js'
import { grounding, type GroundingCall } from './grounding.js'
import { guardTransport, type HttpResponse, type OrgIdentity, type OrgRequest, type RequestGuards, type Transport } from './requests.js'

export const pluginGuards = new AsyncLocalStorage<readonly RequestGuard[]>()

export type Row = Record<string, unknown>

/** A connected org. Every request it makes, by any Salesforce library, passes the guards. */
export class Org {
  private constructor(readonly identity: OrgIdentity, readonly namespace: string | null, readonly connection: Connection, private readonly guards: RequestGuards) {}

  /** An org over a connection that is already open. */
  static over(connection: Connection, identity: OrgIdentity, namespace: string | null, guards: Iterable<RequestGuard> = []): Org {
    const registry: RequestGuards = new GuardRegistry<OrgRequest, HttpResponse>().registerAll(guards)
    registry.registerAll(pluginGuards.getStore() ?? [])
    const writer = mutationGuard()
    if (writer) registry.register(writer)
    guard(connection, identity, registry)
    return new Org(identity, namespace, connection, registry)
  }

  /** The username an alias stands for, or the username itself. */
  static username = OrgSessions.username

  discoverGrounding(directory: string, tokenPath: string, signal?: AbortSignal) {
    return grounding({ org: this.identity, instance: this.connection.instanceUrl, guards: this.guards }, directory, tokenPath, signal)
  }

  runGrounding(directory: string, tokenPath: string, call: GroundingCall, signal?: AbortSignal) {
    return grounding({ org: this.identity, instance: this.connection.instanceUrl, guards: this.guards }, directory, tokenPath, signal, call)
  }

  /** Connect to an org the Salesforce CLI has authorized, by alias or username. */
  static async connect(aliasOrUsername: string, guards: Iterable<RequestGuard> = []): Promise<Org> {
    const { connection, identity, namespace } = await OrgSessions.open(aliasOrUsername)
    return Org.over(connection, identity, namespace, guards)
  }

  /** Every record a query matches. */
  async query<T extends object = Row>(soql: string, { tooling = false } = {}): Promise<T[]> {
    const api = tooling ? this.connection.tooling : this.connection
    const { records } = await api.query<T>(soql, { autoFetch: true, maxFetch: Infinity })
    return records
  }

  /**
   * Run a program that sends its own requests to the org. The guards see them as one write before the program starts,
   * and as answered when it ends. If `run` throws, the write has no answer.
   */
  async whileAnotherProgramWrites<T>(program: string, run: () => Promise<T>): Promise<T> {
    enforce('scripts')
    const results: T[] = []
    await runGuarded({ ...guardContextBase(), org: this.identity, method: 'RUN', path: program, writes: true }, this.guards, async () => {
      results.push(await run())
      return { statusCode: 200, headers: {}, body: '' }
    })
    return results[0]!
  }
}

/** jsforce has no public way to wrap a connection's requests, so this replaces the field they all go through. */
function guard(connection: Connection, identity: OrgIdentity, guards: RequestGuards) {
  const target = connection as unknown as { _transport?: Transport }
  if (typeof target._transport?.httpRequest !== 'function') throw new Error('This version of jsforce cannot be guarded.')
  target._transport = guardTransport(target._transport, identity, guards)
}
