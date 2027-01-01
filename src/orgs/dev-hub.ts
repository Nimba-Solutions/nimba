import type { Org as SalesforceOrg } from '@salesforce/core'
import { NimbaError } from '../errors.js'
import { quote } from '../salesforce/soql.js'
import type { ScratchShape } from '../salesforce/scratch-definition.js'

/** What a Dev Hub knows about a request for a scratch org. */
export type ScratchInfo = {
  Status: string
  ScratchOrg: string | null
  SignupUsername: string | null
  ExpirationDate: string | null
  ErrorCode: string | null
}
export type ScratchRequest = { shape: ScratchShape; days: number; noancestors?: boolean; tag: string }

export interface DevHub {
  readonly username: string
  /** Ask for a scratch org, without waiting for it. Returns the ID of the request. Throws SCRATCH_REFUSED if Salesforce said no. */
  request(request: ScratchRequest): Promise<string>
  /** The ID of the request that carries `tag`. */
  find(tag: string, since: string): Promise<string | undefined>
  read(requestId: string): Promise<ScratchInfo | undefined>
  /** Log in to a scratch org that is ready, and apply the settings in its definition. */
  finish(requestId: string, shape: ScratchShape): Promise<void>
  delete(orgId: string, username: string): Promise<void>
}

/** Connect to a Dev Hub, or to the default one of the Salesforce CLI. */
export async function openDevHub(username?: string): Promise<DevHub> {
  const { ConfigAggregator, Org: SalesforceOrg, OrgConfigProperties } = await import('@salesforce/core')
  const target = username ?? (await ConfigAggregator.create()).getPropertyValue<string>(OrgConfigProperties.TARGET_DEV_HUB)
  if (!target) {
    throw new NimbaError('NO_DEV_HUB', 'A scratch org needs a Dev Hub. Choose one with: sf config set target-dev-hub <alias>')
  }
  try {
    return new SalesforceDevHub(await SalesforceOrg.create({ aliasOrUsername: target }))
  } catch (error) {
    throw new NimbaError('ORG_NOT_FOUND', `The Salesforce CLI has no working authorization for the Dev Hub "${target}".`, { cause: error })
  }
}

class SalesforceDevHub implements DevHub {
  constructor(private readonly hub: SalesforceOrg) {}

  get username() { return this.hub.getUsername()! }
  private get connection() { return this.hub.getConnection() }

  async request({ shape, days, noancestors, tag }: ScratchRequest) {
    const [{ scratchOrgCreate }, { Duration }] = await Promise.all([import('@salesforce/core'), import('@salesforce/kit')])
    const { scratchOrgInfo } = await scratchOrgCreate({
      // The library reads noancestors only when nonamespace is absent.
      hubOrg: this.hub, durationDays: days, ...shape.namespace ? { noancestors } : { nonamespace: true }, wait: Duration.minutes(0),
      orgConfig: { ...shape, description: [shape.description, tag].filter(Boolean).join(' ') },
    }).catch((error: Error) => {
      // An error from Salesforce is named by its code, such as LIMIT_EXCEEDED. Any other error leaves the outcome open.
      if (/^[A-Z_]+$/.test(error.name)) throw new NimbaError('SCRATCH_REFUSED', error.message, { cause: error })
      throw error
    })
    if (!scratchOrgInfo?.Id) throw new Error('The Dev Hub returned no request ID.')
    return scratchOrgInfo.Id
  }

  /** Salesforce cannot filter on Description, so this reads every request since `since`. */
  async find(tag: string, since: string) {
    const { records } = await this.connection.query<{ Id: string; Description: string | null }>(
      `SELECT Id, Description FROM ScratchOrgInfo WHERE CreatedDate >= ${since}`, { autoFetch: true, maxFetch: Infinity })
    return records.find(({ Description }) => Description?.includes(tag))?.Id
  }

  async read(requestId: string) {
    const { records } = await this.connection.query<ScratchInfo>(
      `SELECT Status, ScratchOrg, SignupUsername, ExpirationDate, ErrorCode FROM ScratchOrgInfo WHERE Id = ${quote(requestId)}`)
    return records[0]
  }

  /** The library resumes only what its own cache holds. A crash can come before it writes the cache, so this fills the gap. */
  async finish(requestId: string, shape: ScratchShape) {
    const { ScratchOrgCache, scratchOrgResume } = await import('@salesforce/core')
    const cache = await ScratchOrgCache.create()
    if (!cache.has(requestId)) {
      cache.set(requestId, { hubUsername: this.username, hubBaseUrl: this.connection.instanceUrl, definitionjson: shape })
      await cache.write()
    }
    await scratchOrgResume(requestId)
  }

  async delete(orgId: string, username: string) {
    const { records } = await this.connection.query<{ Id: string }>(`SELECT Id FROM ActiveScratchOrg WHERE ScratchOrg = ${quote(orgId)}`)
    for (const { Id } of records) {
      const result = await this.connection.sobject('ActiveScratchOrg').destroy(Id)
      if (!result.success) throw new Error(result.errors.map(({ message }) => message).join(' '))
    }
    const { AuthRemover } = await import('@salesforce/core')
    await (await AuthRemover.create()).removeAuth(username)
  }
}
