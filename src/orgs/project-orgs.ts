import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { noopLogger, type FlowRunnerHooks, type Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { repeat } from '../network.js'
import type { Confirm, RequestGuard } from '../salesforce/guards.js'
import { Org } from '../salesforce/org.js'
import { NamedScratchSchema, OrgName, requestedShape, type NamedScratch, type ScratchDefinition, type ScratchDefinitions } from './definitions.js'
import { openDevHub, type DevHub, type ScratchInfo } from './dev-hub.js'
import { OrgRecords, type CreatedOrg, type CreatingOrg, type OrgRecord } from './records.js'

/** What a run passes on. `confirm` and `guards` are for the setup flow of a new org. */
export type OrgRun = {
  logger?: Logger; signal?: AbortSignal; confirm?: Confirm; guards?: readonly RequestGuard[]
  progress?: FlowRunnerHooks
  scratch?: (event:
    | { phase: 'request'; detail: string }
    | { phase: 'waiting'; requestId: string; status: string }
    | { phase: 'settings' }
    | { phase: 'ready'; expires: string }
    | { phase: 'setup'; flow: string }
  ) => void
}
export type OrgEntry = {
  name: string
  state: 'not created' | 'expired' | OrgRecord['state']
  isDefault: boolean
  /** Every project can use it. */
  isGlobal: boolean
  username?: string
  expires?: string
  /** For a scratch org, the definition it uses and how many days it lives. */
  config?: string
  days?: number
}
type Settings = {
  /** Finds the setup flow of a scratch org before Nimba creates the org. The result runs the flow in it. */
  setupFlow?: (flow: string) => (org: { name: string; username: string }, run: OrgRun) => Promise<void>
  openHub?: (username?: string) => Promise<DevHub>
  pollEvery?: number
}

const minute = 60_000
/** As in CumulusCI. */
const longestWait = 120 * minute
const expired = (date: string) => Date.parse(date) <= Date.now()

/** The orgs a project has names for: scratch orgs it creates, and orgs connected to it or to every project. Without a folder, only the last. */
export class ProjectOrgs {
  private readonly records: OrgRecords
  private readonly global = new OrgRecords(undefined)
  private readonly settings: Required<Settings>

  constructor(private readonly projectDir: string | undefined, private readonly definitions: ScratchDefinitions, settings: Settings = {}) {
    this.records = new OrgRecords(projectDir)
    this.settings = { setupFlow: () => async () => {}, openHub: openDevHub, pollEvery: 5_000, ...settings }
  }

  get default(): string | undefined {
    return this.records.read().default
  }

  /** Every name, from local records. A scratch org deleted elsewhere still shows as created. */
  list(): OrgEntry[] {
    const { orgs, scratch } = this.records.read()
    return [...new Set([...this.definitions.keys(), ...Object.keys(scratch), ...Object.keys(orgs), ...Object.keys(this.global.read().orgs)])].sort().map(name => this.entry(name))
  }

  /** One name, checked against the Dev Hub. */
  async info(name: string): Promise<OrgEntry> {
    const record = this.known(name)
    const entry = this.entry(name)
    return record?.state === 'created' && !await this.isActive(record) ? { ...entry, state: 'expired' } : entry
  }

  /** The username behind a name. A project scratch org is created if it is missing or expired, unless `create` is false. */
  async username(name: string, { create = true, ...run }: OrgRun & { create?: boolean } = {}): Promise<string> {
    const record = this.record(name)
    if (record?.state === 'connected') return record.username
    if (!record && !this.definition(name)) return name
    if (create) return (await this.obtain(name, run)).org.username
    if (record?.state !== 'created') throw new NimbaError('ORG_NOT_CREATED', `${name} does not exist yet. Create it with: nimba org create ${name}`)
    return record.username
  }

  /** Create a project scratch org, or finish creating it. Refuses if the org exists. */
  async create(name: string, run: OrgRun = {}): Promise<CreatedOrg> {
    if (this.known(name)?.state === 'connected') throw exists(name)
    const { org, isNew } = await this.obtain(name, run)
    if (!isNew) throw exists(name)
    return org
  }

  /** Name a scratch org after a definition of the project. Nimba creates it on first use. */
  async scratch(name: string, settings: NamedScratch): Promise<void> {
    if (!OrgName.safeParse(name).success) throw badName()
    const { success, data, error } = NamedScratchSchema.safeParse(settings)
    if (!success) throw new NimbaError('INVALID_OPTIONS', error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join(' '))
    if (!this.definitions.has(data.config)) {
      throw new NimbaError('SCRATCH_DEFINITION', `This project defines no scratch org named ${data.config}. It has: ${[...this.definitions.keys()].join(', ') || 'none'}.`)
    }
    await this.records.exclusive(name, async () => {
      if (this.records.get(name)) throw exists(name)
      await this.records.setScratch(name, data)
    })
  }

  /** Delete a scratch org this project created, or one it asked for and never finished. */
  async delete(name: string, { signal, logger = noopLogger }: OrgRun = {}): Promise<void> {
    await this.records.exclusive(name, async () => {
      const record = this.known(name)
      if (!record) throw new NimbaError('ORG_NOT_CREATED', `${name} has no org to delete.`)
      if (record.state === 'connected') {
        throw new NimbaError('ORG_NOT_OWNED', `This project did not create ${name}, so Nimba does not delete it.`)
      }
      const hub = await this.settings.openHub(record.hub)
      const requestId = await sentRequest(hub, record)
      if (!requestId) throw unknownRequest(name, record)
      const info = await this.settled(hub, requestId, logger, signal)
      if (info?.Status === 'Active') await hub.delete(info.ScratchOrg!, info.SignupUsername!)
      await this.records.remove(name)
    })
  }

  /** Forget a name, and delete the scratch org behind it. A login that the name stood for stays. */
  async remove(name: string, { global = this.projectDir === undefined, logger = noopLogger, signal }: OrgRun & { global?: boolean } = {}): Promise<void> {
    if (global) {
      if (!this.global.get(name)) throw new NimbaError('ORG_UNKNOWN', `No org that every project can use is named ${name}.`)
      return this.global.forget(name)
    }
    const { orgs: { [name]: record }, scratch } = this.records.read()
    if (!record && !(name in scratch)) {
      if (this.global.get(name)) throw new NimbaError('ORG_IS_GLOBAL', `Every project can use ${name}. To remove it from all of them, add --global-org.`)
      this.known(name)
      throw new NimbaError('ORG_NOT_CREATED', `${name} has no org to remove. nimba.yml or the orgs folder defines the name.`)
    }
    if (record && record.state !== 'connected') {
      await this.delete(name, { signal }).catch((error: unknown) => {
        if (signal?.aborted) throw error
        logger.warn(`Nimba forgets ${name}, but could not delete the org: ${reason(error)}`)
      })
    }
    await this.records.forget(name)
  }

  /**
   * Forget the scratch orgs that have expired. With `includeActive`, delete the others too. A name from nimba.yml stays,
   * and gets a new org when it is next used. Returns the names whose orgs are gone, and those whose org Nimba could not delete.
   */
  async prune({ includeActive = false, ...run }: OrgRun & { includeActive?: boolean } = {}): Promise<{ removed: string[]; failed: { name: string; reason: string }[] }> {
    const removed: string[] = []
    const failed: { name: string; reason: string }[] = []
    for (const [name, record] of Object.entries(this.records.read().orgs)) {
      if (record.state === 'connected') continue
      const isOver = record.state === 'created' && expired(record.expires)
      if (!isOver && !includeActive) continue
      try {
        if (!isOver) await this.delete(name, run)
        await this.records.forget(name)
        removed.push(name)
      } catch (error) {
        if (run.signal?.aborted) throw error
        failed.push({ name, reason: reason(error) })
      }
    }
    return { removed, failed }
  }

  /**
   * Give an org that the Salesforce CLI has authorized a name in this project, or in every project.
   * `account` is its alias or username, or a login that returns one. The login starts only if the name is free.
   */
  async connect(name: string, account: string | (() => Promise<string>), { global = this.projectDir === undefined } = {}): Promise<void> {
    if (!OrgName.safeParse(name).success) throw badName()
    const records = global ? this.global : this.records
    const refuseScratch = () => {
      const { orgs: { [name]: record }, scratch } = records.read()
      if (!global && this.definitions.has(name) || name in scratch || record && record.state !== 'connected') {
        throw new NimbaError('ORG_EXISTS', `${name} is the name of a scratch org of this project. Choose another name.`)
      }
    }
    refuseScratch()
    const { identity: { username } } = await Org.connect(typeof account === 'string' ? account : await account())
    await records.exclusive(name, async () => {
      refuseScratch()
      await records.set(name, { state: 'connected', username })
    })
  }

  /** Choose the org that runs use when they name none. Without a name, there is no default. */
  async setDefault(name: string | undefined): Promise<void> {
    if (this.projectDir === undefined) throw new NimbaError('PROJECT_REQUIRED', 'A default org belongs to a project. Run this in a folder with a nimba.yml.')
    if (name !== undefined) this.known(name)
    await this.records.setDefault(name)
  }

  /** Whether a run may delete the org behind a name: only a scratch org of this project. */
  isScratch(name: string): boolean {
    return this.record(name)?.state !== 'connected' && this.definition(name) !== undefined
  }

  /** What Nimba has under a name. The project's own names come first. */
  private record(name: string): OrgRecord | undefined {
    return this.records.get(name) ?? (this.definition(name) ? undefined : this.global.get(name))
  }

  /** How to create a scratch org: what the project defines, with the changes that `nimba org scratch` made. */
  private definition(name: string): ScratchDefinition | undefined {
    const named = this.records.read().scratch[name]
    if (!named) return this.definitions.get(name)
    const { config, ...changes } = named
    const base = this.definitions.get(config)
    return base && { ...base, ...changes }
  }

  /** The record of a project org, if it has one yet. A name the project does not know is an error. */
  private known(name: string): OrgRecord | undefined {
    const record = this.record(name)
    if (!record && !this.definition(name)) throw new NimbaError('ORG_UNKNOWN', `This project has no org named ${name}.`)
    return record
  }

  private entry(name: string): OrgEntry {
    const { default: chosen, orgs, scratch } = this.records.read()
    const record = this.record(name)
    const definition = this.definition(name)
    const entry = {
      name, isDefault: chosen === name, isGlobal: !!record && (this.projectDir === undefined || !orgs[name]),
      ...definition && { config: scratch[name]?.config ?? name, days: definition.days },
    }
    if (!record) return { ...entry, state: 'not created' }
    if (record.state === 'creating') return { ...entry, state: 'creating' }
    if (record.state === 'connected') return { ...entry, state: 'connected', username: record.username }
    return { ...entry, state: expired(record.expires) ? 'expired' : 'created', username: record.username, expires: record.expires }
  }

  private obtain(name: string, run: OrgRun): Promise<{ org: CreatedOrg; isNew: boolean }> {
    return this.records.exclusive(name, async () => {
      const record = this.known(name)
      if (record?.state === 'connected') throw exists(name)
      if (record?.state === 'created' && await this.isActive(record)) {
        run.logger?.info(`Reusing scratch org ${name}. It expires on ${record.expires.slice(0, 10)}.`)
        return { org: record, isNew: false }
      }
      if (record?.state === 'created') run.logger?.info(`The scratch org ${name} has expired or was deleted, so Nimba creates it again.`)
      const flow = this.definition(name)?.setupFlow
      const setUp = flow === undefined ? undefined : this.settings.setupFlow(flow)
      const org = await this.build(name, record?.state === 'creating' ? record : undefined, run)
      if (flow !== undefined) {
        if (run.scratch) run.scratch({ phase: 'setup', flow })
        else run.logger?.info(`Running setup flow ${flow} for ${name}.`)
      }
      try {
        await setUp?.({ name, username: org.username }, run)
      } catch (error) {
        // The org stays, so that a person can look at it.
        throw new NimbaError('SETUP_FLOW_FAILED', `Nimba created ${name}, but its setup flow ${flow} failed: ${reason(error)} `
          + `Nimba does not run it again by itself. Run it with "nimba flow run ${flow} --org ${name}", or start over with "nimba org delete ${name}".`, { cause: error })
      }
      return { org, isNew: true }
    })
  }

  private async isActive({ hub, requestId, expires }: CreatedOrg): Promise<boolean> {
    return !expired(expires) && (await (await this.settings.openHub(hub)).read(requestId))?.Status === 'Active'
  }

  /** Create an org, or continue a creation that stopped. The record is saved before each step that a crash could lose. */
  private async build(name: string, started: CreatingOrg | undefined, { logger = noopLogger, signal, scratch }: OrgRun): Promise<CreatedOrg> {
    const definition = this.definition(name)
    if (!definition || this.projectDir === undefined) throw new NimbaError('SCRATCH_DEFINITION', `nimba.yml no longer defines the scratch org ${name}.`)
    const shape = requestedShape(this.projectDir, definition)
    const { days, noancestors } = definition
    const hub = await this.settings.openHub(started?.hub ?? definition.hub)
    const request = started ?? newRequest(hub)
    if (!started) await this.records.set(name, request)

    const edition = typeof shape.edition === 'string' ? ` · ${shape.edition} edition` : ''
    const detail = `${relative(this.projectDir, definition.file)}${edition} · ${days} ${days === 1 ? 'day' : 'days'}`
    if (scratch) scratch({ phase: 'request', detail: started ? `Resuming · ${detail}` : detail })
    else logger.info(`${started ? 'Resuming' : 'Creating'} scratch org ${name} · ${detail}`)
    const requestId = started ? await sentRequest(hub, started)
      : await this.submit(name, hub, request, () => hub.request({ shape, days, noancestors, tag: request.tag }))
    if (!requestId) throw unknownRequest(name, request)
    await this.records.set(name, { ...request, requestId })

    const info = await this.settled(hub, requestId, logger, signal, scratch)
    if (info?.Status !== 'Active') {
      await this.records.remove(name)
      throw new NimbaError('SCRATCH_FAILED', `Salesforce did not create ${name}: ${info?.ErrorCode ?? info?.Status ?? 'the request is gone'}.`)
    }
    try {
      if (scratch) scratch({ phase: 'settings' })
      else logger.info(`Scratch org ${name} is active. Logging in and applying settings.`)
      // The address of a new org can take a moment to work. The library reports that only in the text of its own error.
      await repeat(() => hub.finish(requestId, shape), error => error instanceof Error && error.message.includes('fetch failed'))
    } catch (error) {
      throw new NimbaError('SCRATCH_UNFINISHED', `Salesforce created ${name}, but setting it up failed: ${reason(error)} `
        + `Run the command again to continue, or delete the org with: nimba org delete ${name}`, { cause: error })
    }
    const org: CreatedOrg = {
      state: 'created', hub: hub.username, requestId, orgId: info.ScratchOrg!, username: info.SignupUsername!, expires: info.ExpirationDate!,
    }
    await this.records.set(name, org)
    if (scratch) scratch({ phase: 'ready', expires: org.expires.slice(0, 10) })
    else logger.info(`Scratch org ${name} is ready. It expires on ${org.expires.slice(0, 10)}.`)
    return org
  }

  /** Send a request. The record stays after an error unless Salesforce refused, because the request may still arrive. */
  private async submit(name: string, hub: DevHub, { tag, since }: CreatingOrg, send: () => Promise<string>): Promise<string> {
    try {
      return await send()
    } catch (error) {
      const arrived = await hub.find(tag, since)
      if (arrived) return arrived
      if (!(error instanceof NimbaError && error.code === 'SCRATCH_REFUSED')) {
        throw new NimbaError('SCRATCH_UNCONFIRMED', `The Dev Hub may have received the request for ${name}. Check tag ${tag} before retrying. ${reason(error)}`, { cause: error })
      }
      await this.records.remove(name)
      throw new NimbaError('SCRATCH_FAILED', `The Dev Hub did not create ${name}: ${reason(error)}`, { cause: error })
    }
  }

  /** Wait until Salesforce has created the org or given up. */
  private async settled(hub: DevHub, requestId: string, logger: Logger, signal?: AbortSignal, scratch?: OrgRun['scratch']): Promise<ScratchInfo | undefined> {
    const deadline = Date.now() + longestWait
    let status: string | undefined
    let lastUpdate = 0
    for (;;) {
      const info = await hub.read(requestId)
      if (info?.Status !== 'New' && info?.Status !== 'Creating') return info
      if (info.Status !== status || Date.now() - lastUpdate >= 30_000) {
        status = info.Status
        lastUpdate = Date.now()
        if (scratch) scratch({ phase: 'waiting', requestId, status })
        else logger.info(`Scratch org request ${requestId} · ${status}`)
      }
      if (Date.now() > deadline) throw new NimbaError('SCRATCH_PENDING', 'Salesforce is still creating the org. Run the command again to continue.')
      await setTimeout(this.settings.pollEvery, undefined, { signal })
    }
  }
}

/** The search for a lost request starts early, in case this clock is ahead of Salesforce's. */
const newRequest = (hub: DevHub): CreatingOrg => ({
  state: 'creating', hub: hub.username, tag: `nimba-${randomUUID()}`, since: new Date(Date.now() - 10 * minute).toISOString(),
})
/** The ID of the request behind a record, if the request reached Salesforce. */
const sentRequest = async (hub: DevHub, record: CreatingOrg | CreatedOrg) =>
  record.requestId ?? (record.state === 'creating' ? hub.find(record.tag, record.since) : undefined)
const exists = (name: string) => new NimbaError('ORG_EXISTS', `${name} already exists. Delete it first to create it again.`)
const unknownRequest = (name: string, record: CreatingOrg | CreatedOrg) => new NimbaError('SCRATCH_UNCONFIRMED',
  `Check the Dev Hub for ${record.state === 'creating' ? record.tag : name}. No new request was sent. Only after confirming there is no outstanding request, run nimba org remove ${name}.`)
const badName = () => new NimbaError('ORG_NAME', 'An org name holds letters, digits, _ and -.')
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
