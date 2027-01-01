import { setTimeout as pause } from 'node:timers/promises'
import { FlowRunner, type Logger, type TaskRegistry } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { installable } from '../tasks/installable.js'
import type { NimbaContext } from '../tasks/task.js'
import { covers, current, failedAt, isPast, leftOut, maxStarts, stepState, unanswered, type InstallEvent, type InstallLog } from './log.js'
import { OrgLock } from './org-lock.js'
import { releaseDecider, runChecks, type Finding } from './preflight.js'
import { filesOf, installsDir, optionalSteps, type Release, type ReleaseStep } from './release.js'
import { hooks, type Failure, type Hook } from './steps.js'

/** A failure names no step when a check stopped the install before the first one. */
export type InstallResult = { state: 'done' } | { state: 'failed'; step?: string; message: string } | { state: 'interrupted'; step: string; message: string }
type StepFailure = { step: string; message: string }

/** Someone stopped the install, so nothing more runs, not even a hook. */
class Cancelled extends Error {
  constructor(readonly at: StepFailure) { super(at.message) }
}

export type Signals = {
  /** Report a step only after its state is saved, without exposing task inputs or results. */
  onStep?: (path: string, name: string, state: 'started' | 'done' | 'failed' | 'ignored') => void
  /** Cancels the step in progress. */
  signal?: AbortSignal
  /** Lets the step in progress finish, and throws before the next one. */
  stop?: AbortSignal
}

/**
 * One run of an install. It goes through the whole flow as flowkit does, and passes over what the log says
 * is done, so that a run after a failure or a crash continues in the right place.
 */
export class InstallRun {
  /** The step in progress. */
  step = ''
  lock?: OrgLock
  private readonly lost = new AbortController()
  private readonly signal: AbortSignal
  private lockTaken = false

  constructor(private readonly release: Release, private readonly log: InstallLog, private readonly registry: TaskRegistry,
    private readonly events: InstallEvent[], private readonly org: Org, private readonly logger: Logger, private readonly signals: Signals) {
    this.signal = AbortSignal.any([this.lost.signal, ...signals.signal ? [signals.signal] : []])
  }

  async start(): Promise<InstallResult> {
    const waiting = await this.waiting()
    if (waiting) return { state: 'interrupted', ...waiting }
    try {
      const refusal = await this.check()
      if (refusal) return { state: 'failed', message: refusal }
      const at = failedAt(this.events)
      if (at !== undefined) await this.record({ type: 'continued', at })
      const failure = await this.runFlow('')
      if (!failure) return { state: 'done' }
      // Say at once that continuing will not help before someone has looked.
      const undecided = await this.waiting()
      return undecided ? { state: 'interrupted', ...undecided } : { state: 'failed', ...failure }
    } catch (error) {
      if (error instanceof Cancelled) return { state: 'failed', ...error.at }
      throw error
    } finally {
      await this.lock?.release()
    }
  }

  /** The step that a person has to look at before anything else runs. */
  private async waiting(): Promise<StepFailure | undefined> {
    let found: StepFailure | undefined
    for (const { path, classPath, ...step } of this.release.steps) {
      const task = installable(await this.registry.resolve(classPath))
      if (!task) throw new NimbaError('NOT_INSTALLABLE', `Step ${path} (${titleOf(step)}) cannot run in a customer org.`)
      const state = stepState(this.events, path)
      if (found || state !== 'stuck' && (state !== 'interrupted' || task.repeatable)) continue
      const last = this.events.findLast(event => 'step' in event && event.step === path)
      const lost = unanswered(this.events, path)
      const happened = state === 'stuck' ? `started ${maxStarts} times and never finished.`
        : last?.type === 'step-failed' && !lost ? `sent changes and then failed. Some of the changes may still be in the org. The error: ${last.message.trim()}`
        : `sent changes and did not finish.${lost ? ` Salesforce did not answer ${lost} of them.` : ''}`
      found = { step: path, message: `Step ${path} (${titleOf(step)}) ${happened}` }
    }
    return found
  }

  /** Run the publisher's checks, unless they passed before in this install. Returns what stands in the way. */
  private async check(): Promise<string | undefined> {
    if (this.events.some(event => event.type === 'checked')) return undefined
    const findings = await runChecks(this.release, this.org)
    const of = (...actions: Finding['action'][]) => findings.filter(({ action }) => actions.includes(action))
    const errors = of('error')
    if (errors.length) return errors.map(({ message }) => message).join('\n')
    const optional = of('optional').map(({ path }) => path)
    const allowed = optionalSteps(this.release, optional)
    const needed = leftOut(this.events).filter(step => !allowed.includes(step))
    if (needed.length) {
      await this.record({ type: 'put-back', steps: needed })
      const names = this.release.steps.filter(({ path }) => needed.includes(path)).map(titleOf)
      return `This org needs these steps, which you chose to leave out: ${names.join(', ')}. Continue the install to include them.`
    }
    if (!this.lockTaken) {
      // Refuse without writing to the org, but another install may change it before we get the lock.
      await this.holdOrg()
      if (this.release.checks.length) return this.check()
    }
    for (const { message } of of('warn')) this.logger.warn(message)
    const hidden = of('hide').map(({ path }) => path)
    await this.record({ type: 'checked', skip: [...of('skip').map(({ path }) => path), ...hidden], ...hidden.length && { hidden }, ...optional.length && { optional } })
    return undefined
  }

  /** A failure in `on_start` or in a step ends the flow. A failure in another hook changes nothing. */
  private async runFlow(path: string): Promise<StepFailure | undefined> {
    const failure = await this.runSteps(under(path, 'on_start')) ?? await this.runSteps(path)
    const onFailure = under(path, 'on_failure')
    await this.runHook(failure ? onFailure : under(path, 'on_success'))
    if (!failure && this.unfinished(onFailure).length) await this.record({ type: 'condition', path: onFailure, met: false })
    await this.runHook(under(path, 'finally'))
    return failure
  }

  private async runSteps(path: string): Promise<StepFailure | undefined> {
    for (const child of this.childrenOf(path)) {
      const failure = await this.runChild(child, this.release.failures?.[child] ?? {})
      if (failure) return failure
    }
    return undefined
  }

  private async runHook(path: string) {
    for (const child of this.childrenOf(path)) await this.runChild(child, { ...this.release.failures?.[child], ignore_failure: true })
  }

  /** Run a step, or a nested flow, which can also be a task that became several steps. */
  private async runChild(path: string, policy: Failure): Promise<StepFailure | undefined> {
    const unfinished = this.unfinished(path)
    if (!unfinished.length) return undefined
    const step = unfinished.find(step => step.path === path)
    const met = await this.isMet(path, unfinished[0]!, !!step && !!policy.ignore_failure)
    if (met === false) return undefined
    let failure = met === true ? step ? await this.runStep(step, policy) : await this.runFlow(path) : met
    if (step) return policy.ignore_failure ? undefined : failure
    while (met === true && failure && this.mayRetry(path, policy, failure)) {
      this.logger.warn(`${failure.message} Starting the flow at step ${path} again.`)
      await pause(policy.retryDelay ?? 0, undefined, { signal: this.signal })
      await this.record({ type: 'flow-retrying', path })
      failure = await this.runFlow(path)
    }
    if (!failure || !policy.ignore_failure) return failure
    await this.record({ type: 'flow-failed', path, message: failure.message })
    return undefined
  }

  private mayRetry(path: string, { retries = 0, retryOn }: Failure, { message }: StepFailure): boolean {
    const used = current(this.events).filter(event => event.type === 'flow-retrying' && event.path === path).length
    return used < retries && (retryOn === undefined || message.includes(retryOn))
  }

  private async runStep({ path, classPath, options, source }: ReleaseStep, { retries, retryDelay, retryOn, ignore_failure: ignored }: Failure): Promise<StepFailure | undefined> {
    this.throwIfStopped()
    await this.holdOrg()
    this.step = path
    await this.record({ type: 'step-started', step: path })
    const result = await this.runnerFor(source).runTask(classPath, options, {
      retries, retryDelay, retryOn, signal: this.signal,
      beforeRetry: (_step, attempt) => this.logger.warn(`Step ${path} failed on attempt ${attempt}, and starts again.`),
    })
    if (result.success) {
      await this.record({ type: 'step-done', step: path, ...result.data && { data: result.data } })
      return undefined
    }
    return this.failed(path, result.error, ignored)
  }

  private async failed(step: string, error: Error | undefined, ignored: boolean | undefined): Promise<StepFailure> {
    const reason: unknown = this.lost.signal.aborted ? this.lost.signal.reason : error
    const message = reason instanceof Error ? reason.message : 'The step failed.'
    const cancelled = this.signal.aborted
    await this.record({ type: 'step-failed', step, message, ...cancelled ? { cancelled } : ignored && { ignored } })
    if (cancelled) throw new Cancelled({ step, message })
    if (ignored) this.logger.warn(`Step ${step} failed, and the install goes on without it: ${message}`)
    return { step, message }
  }

  /** Decide the condition of a step or nested flow, once. One that cannot be decided is a failure of the first step it is about. */
  private async isMet(path: string, first: ReleaseStep, ignored: boolean): Promise<boolean | StepFailure> {
    const when = this.release.conditions[path]
    if (when === undefined) return true
    const known = current(this.events).findLast(event => event.type === 'condition' && event.path === path)
    if (known?.type === 'condition') return known.met
    this.throwIfStopped()
    try {
      const met = await releaseDecider(this.release, this.org)(when)
      await this.record({ type: 'condition', path, met })
      return met
    } catch (error) {
      return this.failed(first.path, error as Error, ignored)
    }
  }

  /** The steps and nested flows directly inside a flow or a hook, in order. */
  private childrenOf(path: string): string[] {
    const depth = path ? path.split('/').length : 0
    const names = this.release.steps.filter(step => step.path !== path && covers(path, step.path)).map(step => step.path.split('/').slice(0, depth + 1))
    return [...new Set(names.filter(name => !hooks.includes(name.at(-1) as Hook)).map(name => name.join('/')))]
  }

  private readonly unfinished = (path: string) => this.release.steps.filter(step => covers(path, step.path) && !isPast(stepState(this.events, step.path)))

  /** Taken as late as possible, so an install that changes nothing writes nothing to the org. */
  private async holdOrg() {
    if (this.lockTaken) return
    const own = this.events.findLast(event => event.type === 'org-held')
    this.lock = await OrgLock.take(this.org, { logger: this.logger, signal: this.signals.signal, lost: this.lost, own: own?.type === 'org-held' ? own.id : undefined })
    this.lockTaken = true
    if (this.lock) await this.record({ type: 'org-held', id: this.lock.id })
  }

  private throwIfStopped() {
    this.signal.throwIfAborted()
    this.signals.stop?.throwIfAborted()
  }

  private runnerFor(source: string | undefined): FlowRunner {
    const context: NimbaContext = { projectDir: filesOf(this.release, source), stateDir: installsDir(this.release), org: this.org, logger: this.logger, signal: this.signal }
    return new FlowRunner({ tasks: {}, flows: {}, registry: this.registry, context, logger: this.logger })
  }

  async record(event: InstallEvent) {
    await this.log.append(event)
    this.events.push(event)
    if (this.signals.onStep && (event.type === 'step-started' || event.type === 'step-done' || event.type === 'step-failed')) {
      const step = this.release.steps.find(step => step.path === event.step)!
      const state = event.type === 'step-started' ? 'started' : event.type === 'step-done' ? 'done' : event.ignored ? 'ignored' : 'failed'
      this.signals.onStep(event.step, titleOf(step), state)
    }
  }
}

const under = (path: string, hook: Hook) => path ? `${path}/${hook}` : hook
const titleOf = ({ ui_options, name }: Pick<ReleaseStep, 'ui_options' | 'name'>) => ui_options?.name ?? name
