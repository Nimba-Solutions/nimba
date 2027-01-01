import { noopLogger, type Logger, type TaskRegistry } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { WriteJournal } from '../salesforce/guards.js'
import type { Org } from '../salesforce/org.js'
import { InstallRun, type InstallResult, type Signals } from './install-run.js'
import { leftOut, stepState, type InstallEvent, type InstallLog } from './log.js'
import { isLockRequest } from './org-lock.js'
import { optionalSteps, type Release } from './release.js'

export type { InstallResult } from './install-run.js'

/** One install of a release into one org. Running it again continues after the last finished step. */
export class Install {
  private current?: InstallRun
  private readonly sent = new Set<string>()

  constructor(private readonly release: Release, private readonly log: InstallLog, private readonly registry: TaskRegistry) {}

  /** Give this to the org's connection, so each write is saved under its step before it is sent. */
  readonly journal: WriteJournal = {
    sending: async ({ id, method, path }) => {
      if (isLockRequest({ path })) return
      if (!this.current) throw new Error('Only a running install may change the org.')
      await this.current.lock?.confirm()
      await this.current.record({ type: 'write-sent', step: this.current.step, id, method, path })
      this.sent.add(id)
    },
    answered: async (id, status, refused) => {
      if (this.sent.delete(id)) await this.current?.record({ type: 'write-answered', id, status, ...refused && { refused } })
    },
  }

  async run(org: Org, { logger = noopLogger, ...signals }: { logger?: Logger } & Signals = {}): Promise<InstallResult> {
    const events = await this.log.read()
    this.requireOptional(leftOut(events), events)
    this.current = new InstallRun(this.release, this.log, this.registry, events, org, logger, signals)
    return this.current.start()
  }

  /** Install without these steps, unless they have run already. */
  async leaveOut(steps: string[]): Promise<void> {
    this.requireOptional(steps, await this.log.read())
    await this.log.append({ type: 'left-out', steps })
  }

  /** Until the checks have run, a step counts as optional if a check could make it so. */
  private requireOptional(steps: string[], events: InstallEvent[]) {
    const checked = events.findLast(event => event.type === 'checked')
    const byCheck = checked?.type === 'checked' ? checked.optional ?? []
      : this.release.checks.filter(check => check.action === 'optional').map(check => check.path)
    const optional = optionalSteps(this.release, byCheck)
    const refused = steps.find(step => !optional.includes(step))
    if (refused !== undefined) {
      throw new NimbaError('NOT_OPTIONAL', `Step ${refused} cannot be left out. ${optional.length ? `The optional steps are ${optional.join(', ')}.` : 'No step is optional.'}`)
    }
  }

  /** Record a person's decision about an interrupted step: it is done, or it may run again. */
  async settle(step: string, decision: { done: boolean; reason: string }): Promise<void> {
    const state = stepState(await this.log.read(), step)
    if (state !== 'interrupted' && state !== 'stuck') throw new NimbaError('NOT_INTERRUPTED', `Step ${step} is not waiting for a decision.`)
    await this.log.append({ type: 'step-settled', step, ...decision })
  }
}
