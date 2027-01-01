import { setTimeout as pause } from 'node:timers/promises'
import type { Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'

const object = 'MetadataContainer'
/** Salesforce allows one MetadataContainer of a name in an org, whoever creates it. Nothing in the org's setup shows it. */
const name = 'NimbaInstall'

/** Whether a request to an org is about the lock, and not a change that a step makes. */
export const isLockRequest = ({ path }: { path: string }) => new RegExp(`/tooling/sobjects/${object}(/|$)`).test(path)

/** `refresh` is how often a holder shows that it is alive. After `stale` without that, another install takes the lock. In milliseconds. */
const defaultTimes = { refresh: 30_000, stale: 90_000 }

type Settings = {
  logger: Logger
  signal?: AbortSignal
  /** Aborted when another install has taken the lock. */
  lost: AbortController
  /** A lock that this install left behind when it was stopped. Nobody else can be using it. */
  own?: string
  times?: typeof defaultTimes
}

/** Keeps other installs by Nimba out of an org, from any machine. It is a record in the org, which goes away at the end. */
export class OrgLock {
  private confirmed = Date.now()
  private readonly timer: NodeJS.Timeout

  private constructor(readonly id: string, private readonly org: Org, private readonly settings: Settings & { times: typeof defaultTimes }) {
    // A refresh that Salesforce did not answer is tried again. `confirm` stops the writes until one succeeds.
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), settings.times.refresh)
  }

  /** Throws INSTALL_RUNNING when another install has the org. Undefined when this org or user cannot have a lock. */
  static async take(org: Org, settings: Settings): Promise<OrgLock | undefined> {
    const { logger, own, times = defaultTimes } = settings
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { id } = await records(org).create({ Name: name })
        return new OrgLock(id!, org, { ...settings, times })
      } catch (error) {
        if (codeOf(error) !== 'DUPLICATE_VALUE') {
          if (!['NOT_FOUND', 'INVALID_TYPE', 'INSUFFICIENT_ACCESS', 'INSUFFICIENT_ACCESS_OR_READONLY'].includes(codeOf(error) ?? '')) throw error
          logger.warn('Nimba cannot tell in this org whether another install is running. Make sure that nobody else installs into it now.')
          return undefined
        }
      }
      const found = await find(org)
      if (found && found.Id !== own && !await isAbandoned(org, found, settings.signal, logger, times.stale)) break
      if (found) await remove(org, found.Id)
    }
    throw new NimbaError('INSTALL_RUNNING', 'Another install is running in this org. Try again when it finishes.')
  }

  /** Call this before a write. A computer that slept may have lost the org without knowing. */
  async confirm(): Promise<void> {
    this.settings.lost.signal.throwIfAborted()
    if (Date.now() - this.confirmed <= 2 * this.settings.times.refresh) return
    await this.refresh()
    this.settings.lost.signal.throwIfAborted()
  }

  async release(): Promise<void> {
    clearInterval(this.timer)
    if (this.settings.lost.signal.aborted) return
    await remove(this.org, this.id).catch(() =>
      this.settings.logger.warn(`The org still holds the ${object} ${name}, because Salesforce did not answer. The next install removes it.`))
  }

  private async refresh(): Promise<void> {
    const now = Date.now()
    try {
      await records(this.org).update({ Id: this.id, Name: name })
      this.confirmed = now
    } catch (error) {
      if (!isGone(error)) throw error
      this.settings.lost.abort(new NimbaError('INSTALL_RUNNING', 'Another install took over this org while this one was not responding. Continue when it finishes.'))
    }
  }
}

type LockRecord = { Id: string; SystemModstamp: string }

const records = (org: Org) => org.connection.tooling.sobject(object)
const find = async (org: Org): Promise<LockRecord | undefined> =>
  (await org.query<LockRecord>(`SELECT Id, SystemModstamp FROM ${object} WHERE Name = '${name}'`, { tooling: true }))[0]

async function remove(org: Org, id: string) {
  await records(org).delete(id).catch(error => { if (!isGone(error)) throw error })
}

/** Whether nobody refreshed the lock for `stale` milliseconds. The clock of the holder does not matter. */
async function isAbandoned(org: Org, seen: LockRecord, signal: AbortSignal | undefined, logger: Logger, stale: number): Promise<boolean> {
  logger.info('Another install may be running in this org. This takes a moment to find out.')
  for (const until = Date.now() + stale; Date.now() < until;) {
    await pause(stale / 18, undefined, { signal })
    const found = await find(org)
    if (!found) return true
    if (found.Id !== seen.Id || found.SystemModstamp !== seen.SystemModstamp) return false
  }
  return true
}

const codeOf = (error: unknown) => error instanceof Error && 'errorCode' in error ? String(error.errorCode) : undefined
/** What Salesforce answers about a record that somebody deleted. */
const isGone = (error: unknown) => ['INVALID_ID_FIELD', 'INVALID_CROSS_REFERENCE_KEY', 'ENTITY_IS_DELETED', 'NOT_FOUND'].includes(codeOf(error) ?? '')
