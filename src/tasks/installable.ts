import type { Logger, TaskConstructor } from '@db-lyon/flowkit'
import type { Org } from '../salesforce/org.js'

/** What a step puts in the org: metadata, Apex that runs once, a package, records, or something else. */
export const stepKinds = ['metadata', 'onetime', 'managed', 'data', 'other'] as const
export type StepKind = typeof stepKinds[number]

/**
 * What a task class declares so that a published release may run it in a customer's org. A task
 * without this never enters a release.
 */
export interface Installable {
  /** Replace an option whose meaning changes, such as the latest version, with what it means when the release is published. */
  pin?(options: Record<string, unknown>, projectDir: string, logger: Logger): Promise<Record<string, unknown>>
  /** The project files a step with these options needs, as paths inside the project. */
  files(options: Record<string, unknown>, projectDir: string): Promise<string[]>
  /**
   * Whether running the step again after an interruption is safe, because the task looks at the org
   * before it writes or declares a final state. Other steps stop for a person to decide.
   */
  repeatable: boolean
  /** Defaults to `other`. */
  kind?: StepKind
  /** What a customer sees when the flow gives the step no name. `project` holds the settings of the project. */
  title?(options: Record<string, unknown>, project: Record<string, unknown>): string
}

/** A step of a release that stands in for a task. */
export type FrozenStep = {
  /** What a customer sees. */
  name: string
  kind: StepKind
  classPath: string
  options: Record<string, unknown>
  /** The name by which the task's `ui_options` can describe this step. */
  key: string
  /** The project files the step needs, as paths inside the project. */
  files?: string[]
}

/** What a task class declares when fixed steps do its work in a customer's org. */
export interface Freezable {
  /**
   * Work out the steps as of now. It writes the files that the project does not have into `folder` of `filesDir`, which holds
   * the files of the release. `devHub` finds versions while publishing. The steps must not need one, because a customer has none.
   */
  freeze(options: Record<string, unknown>, target: { projectDir: string; filesDir: string; folder: string; logger: Logger; devHub: () => Promise<Org> }): Promise<FrozenStep[]>
}

export const freezable = (task: TaskConstructor): Freezable | undefined => (task as { freezable?: Freezable }).freezable
export const installable = (task: TaskConstructor): Installable | undefined => (task as { installable?: Installable }).installable
export const noFiles = async (): Promise<string[]> => []
