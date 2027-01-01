import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { AuthFields, AuthInfo, Connection } from '@salesforce/core'
import { NimbaError } from '../errors.js'
import type { OrgIdentity } from './requests.js'

type Organization = { Id: string; IsSandbox: boolean; TrialExpirationDate: string | null; NamespacePrefix: string | null }
type Classification = { identity: OrgIdentity; namespace: string | null }
type Session = Classification & { authInfo: AuthInfo; version: string; fields: string }
type Pending = { revision: string; session: Promise<Session> }

const active = new AsyncLocalStorage<OrgSessions>()
// API discovery updates the Salesforce CLI's version cache during first use.
function revisionOf(value: AuthFields | null | undefined) {
  const { instanceApiVersion, instanceApiVersionLastRetrieved, ...credentials } = value ?? {}
  return createHash('sha256').update(JSON.stringify(credentials)).digest('hex')
}

async function classify(connection: Connection, name: string): Promise<Classification> {
  const { records: [row] } = await connection.query<Organization>(
    'SELECT Id, IsSandbox, TrialExpirationDate, NamespacePrefix FROM Organization')
  if (!row) throw new NimbaError('ORG_NOT_FOUND', `"${name}" did not identify itself.`)
  const kind = !row.IsSandbox ? 'production' : row.TrialExpirationDate ? 'scratch' : 'sandbox'
  return { identity: { orgId: row.Id, username: connection.getUsername() ?? name, kind }, namespace: row.NamespacePrefix }
}

async function uncached(aliasOrUsername: string) {
  const { Org } = await import('@salesforce/core')
  let connection: Connection
  try {
    connection = (await Org.create({ aliasOrUsername })).getConnection()
  } catch (error) {
    throw new NimbaError('ORG_NOT_FOUND', `The Salesforce CLI has no working authorization for "${aliasOrUsername}". To log in to an org and name it, use: nimba org connect <name>`, { cause: error })
  }
  return { connection, ...await classify(connection, aliasOrUsername) }
}

/** One per daemon. Only Salesforce authorization and classification survive a call. */
export class OrgSessions {
  private readonly sessions = new Map<string, Pending>()

  run<T>(work: () => T): T {
    return active.run(this, work)
  }

  static async username(name: string) {
    const { StateAggregator } = await import('@salesforce/core')
    const state = active.getStore() ? await StateAggregator.create() : await StateAggregator.getInstance()
    return state.aliases.resolveUsername(name)
  }

  static async open(name: string) {
    const pool = active.getStore()
    return pool ? pool.connect(name) : uncached(name)
  }

  private async connect(name: string) {
    const { Connection, StateAggregator } = await import('@salesforce/core')
    // CLI login, logout and alias changes happen outside this process.
    const state = await StateAggregator.create()
    const username = state.aliases.resolveUsername(name)
    if (username.includes('!')) return uncached(username)
    const key = state.orgs.getPath(username)
    const fields = await state.orgs.peek(username)
    if (!fields?.accessToken) {
      this.sessions.delete(key)
      throw new NimbaError('ORG_NOT_FOUND', 'Sign in to the org with the Salesforce CLI.')
    }
    const revision = revisionOf(fields)
    let entry = this.sessions.get(key)
    if (entry?.revision !== revision) {
      entry = { revision, session: authenticate(username) }
      this.sessions.set(key, entry)
    }
    try {
      const session = await entry.session
      // Never wrap the same jsforce transport twice. Each caller owns its guards and cancellation.
      const connection = await Connection.create({ authInfo: session.authInfo, connectionOptions: { version: session.version } })
      if (this.sessions.get(key) !== entry || revisionOf(session.authInfo.getFields()) !== session.fields
        || revisionOf(await state.orgs.peek(username)) !== revision) {
        throw new NimbaError('AUTH_CHANGED', 'The Salesforce authorization changed. Start a new run.')
      }
      return { connection, identity: { ...session.identity }, namespace: session.namespace }
    } catch (error) {
      if (this.sessions.get(key) === entry) this.sessions.delete(key)
      throw error
    }
  }
}

async function authenticate(username: string): Promise<Session> {
  const { AuthInfo, Connection } = await import('@salesforce/core')
  const authInfo = await AuthInfo.create({ username })
  const connection = await Connection.create({ authInfo })
  const classification = await classify(connection, username)
  return { ...classification, authInfo, version: connection.getApiVersion(), fields: revisionOf(authInfo.getFields()) }
}
