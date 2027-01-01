import { BaseTask, type TaskContext } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'

/** What Nimba adds to flowkit's task context. */
export interface NimbaContext extends TaskContext {
  readonly background?: { unscheduleApex: unknown }
  readonly projectDir: string
  /** The org the run targets. Absent when the run names none. */
  readonly org?: Org
  /** Opens the default Dev Hub of the Salesforce CLI, for a task whose org is another one. Absent in an install. */
  readonly devHub?: () => Promise<Org>
  /** The login of a service, by attribute: `github`, or one that `services` in nimba.yml defines. Without a name, the default login. Absent in an install. */
  readonly service?: (service: string, name?: string) => Promise<Record<string, string>>
  /** What the run called the org, such as `dev`. */
  readonly orgName?: string
  /** Where a task keeps what a later step or run needs. Defaults to ~/.nimba. An install keeps it with its release, for whichever machine continues it. */
  readonly stateDir?: string
  /** The tasks that a flow of the project runs, those of nested flows included. Absent in an install, which has no flows. */
  readonly tasksOf?: (flow: string) => Promise<FlowTask[]>
  /** The folder of a repository or folder that the project names under `sources`, or undefined for another name. Absent in an install. */
  readonly sourceFolder?: (source: string) => string | undefined
}

/** A task as a flow runs it. References in its options are not filled in yet. */
export type FlowTask = { classPath: string; options: Record<string, unknown> }

/** A flowkit task that works on the run's org. */
export abstract class OrgTask<Options = Record<string, unknown>> extends BaseTask<Options> {
  declare protected ctx: NimbaContext

  get taskName() { return this.constructor.name }

  protected get org(): Org {
    if (!this.ctx.org) throw new NimbaError('ORG_REQUIRED', 'This task needs an org. Name one with --org.')
    return this.ctx.org
  }
}

