import type { MetadataRequest, MetadataResult } from '../grounding/query.js'
import { fingerprint } from './contract.js'
import { resolve } from 'node:path'
import type { FlowRunner, FlowRunResult, Logger, TaskResult } from '@db-lyon/flowkit'
import { loadProject, type LoadedProject } from '../config.js'
import { scratchDefinitions, type NamedScratch, type ScratchDefinitions } from '../orgs/definitions.js'
import { ProjectOrgs, type OrgEntry, type OrgRun } from '../orgs/project-orgs.js'
import type { CreatedOrg } from '../orgs/records.js'
import { Project as Runtime, type RunOptions } from '../project.js'
import type { Release } from '../publisher/release.js'
import type { SalesforceJob } from '../salesforce/jobs.js'
import type * as Releases from '../releases.js'
import { connect, history, invoke, jobsFor, review, writesFor } from './client.js'

export class DaemonOrgs extends ProjectOrgs {
  private readonly root: string
  constructor(directory?: string, definitions: ScratchDefinitions = new Map()) {
    super(directory, definitions)
    this.root = directory ?? process.cwd()
  }
  override info(name: string) { return invoke<OrgEntry>(this.root, { kind: 'info', name }) }
  override username(name: string, run: OrgRun & { create?: boolean } = {}) {
    return invoke<string>(this.root, { kind: 'username', name, create: run.create }, run)
  }
  override create(name: string, run?: OrgRun) {
    return invoke<CreatedOrg>(this.root, { kind: 'create', name }, run)
  }
  override delete(name: string, run?: OrgRun) {
    return invoke<void>(this.root, { kind: 'delete', name }, run)
  }
  override remove(name: string, run: OrgRun & { global?: boolean } = {}) {
    return invoke<void>(this.root, { kind: 'remove', name, global: run.global }, run)
  }
  override prune(run: OrgRun & { includeActive?: boolean } = {}) {
    return invoke<Awaited<ReturnType<ProjectOrgs['prune']>>>(this.root, { kind: 'prune', includeActive: run.includeActive }, run)
  }
  override connect(name: string, account: string | (() => Promise<string>), options: { global?: boolean } = {}) {
    return invoke<void>(this.root, { kind: 'connect', name, account: typeof account === 'string' ? account : undefined,
      global: options.global }, typeof account === 'function' ? { login: account } : {})
  }
  override scratch(name: string, settings: NamedScratch) {
    return invoke<void>(this.root, { kind: 'scratch', name, settings })
  }
  override setDefault(name: string | undefined) {
    return invoke<void>(this.root, { kind: 'default', name })
  }
}

export class Project extends Runtime {
  override readonly orgs: DaemonOrgs
  protected constructor(loaded: LoadedProject) {
    super(loaded)
    this.orgs = new DaemonOrgs(this.directory, scratchDefinitions(this.directory, this.config.orgs))
  }
  static override async load(folder = process.cwd()) {
    return new Project(await loadProject(folder, 'frozen'))
  }
  daemon() { return connect(true, this.directory) }
  actions() {
    return invoke<ReturnType<import('./bridge.js').OrgBridge['list']>>(this.directory, { kind: 'actions' })
  }
  metadata<T extends MetadataRequest>(request: T, run?: RunOptions) {
    return invoke<MetadataResult<T>>(this.directory, { kind: 'metadata', request }, run)
  }
  action(org: string, action: string, input: Record<string, unknown>, run?: RunOptions) {
    return invoke<unknown>(this.directory, { kind: 'action', name: org, action, input }, run)
  }
  writes(runId: string) { return writesFor(runId, this.directory) }
  jobs(runId?: string) { return jobsFor(runId, this.directory) }
  reviewRun(runId: string) { return review(runId, this.directory) }
  reconcileJob(id: string, decision: string) { return invoke<SalesforceJob>(this.directory, { kind: 'reconcile', id, decision }) }
  turns(sessionId: string) { return history(sessionId, this.directory) }
  resumeJob(id: string) { return invoke<SalesforceJob>(this.directory, { kind: 'resume', id }) }

  override runTask(name: string, options: Record<string, unknown> = {}, run?: RunOptions) {
    return invoke<TaskResult>(this.directory, { kind: 'task', name, options, config: fingerprint(this.config) }, run)
  }
  override runFlow(name: string, options: Record<string, Record<string, unknown>> = {}, run?: RunOptions) {
    return invoke<FlowRunResult>(this.directory, { kind: 'flow', name, options, config: fingerprint(this.config) }, run)
  }
  override dependencies(strategy: string, logger?: Logger) {
    return invoke<string[]>(this.directory, { kind: 'dependencies', strategy }, { logger })
  }
  override publish(flow: string, version: string, directory: string, logger?: Logger) {
    return invoke<Release>(this.directory, { kind: 'publish', flow, version, directory: resolve(directory) }, { logger })
  }

  override async runner(run: RunOptions = {}): Promise<FlowRunner> {
    const runner = await super.runner()
    const plan = runner.run.bind(runner)
    runner.runTask = (name, options, retry) => {
      if (!retry) return this.runTask(name, options, run)
      const { retries, retryOn, priorAttempts, retryDelay, retryWhen, beforeRetry, signal } = retry
      return invoke<TaskResult>(this.directory, {
        kind: 'task', name, options: options ?? {}, config: fingerprint(this.config),
        retry: { retries, retryOn, priorAttempts, retryDelay: typeof retryDelay === 'function' ? 'callback' : retryDelay, retryWhen: !!retryWhen },
      }, { ...run, retry, signal: signal && run.signal ? AbortSignal.any([signal, run.signal]) : signal ?? run.signal,
        ...beforeRetry && { observe: false, progress: { ...run.progress, beforeRetry } } })
    }
    runner.run = options => options.plan ? plan(options) : invoke<FlowRunResult>(this.directory, { kind: 'runner', options, config: fingerprint(this.config) }, run)
    return runner
  }
}

export const installRelease: typeof Releases.installRelease = (folder, options) =>
  invoke(process.cwd(), { kind: 'install', folder: resolve(folder), org: options.org, leaveOut: options.leaveOut }, options)

export const settleStep: typeof Releases.settleStep = (folder, options) =>
  invoke(process.cwd(), { kind: 'settle', folder: resolve(folder), ...options })
