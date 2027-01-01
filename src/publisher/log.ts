import { appendFile, mkdir, readFile, truncate } from 'node:fs/promises'
import { dirname } from 'node:path'
import { repeatedHook } from './steps.js'

/** What happened in one install, in order. Its state is always worked out from these, never stored. */
export type InstallEvent =
  /** The admin chose to install without these steps. */
  | { type: 'left-out'; steps: string[] }
  /** This org needs these steps, so the choice to leave them out no longer counts. */
  | { type: 'put-back'; steps: string[] }
  /**
   * No check failed. `skip` holds the paths that a check leaves out, `hidden` those of them that customers do not see,
   * and `optional` the paths that a check lets the admin leave out.
   */
  | { type: 'checked'; skip: string[]; hidden?: string[]; optional?: string[] }
  /** The `when` of a step or nested flow was decided. The answer holds until the flow around it starts again. */
  | { type: 'condition'; path: string; met: boolean }
  /** The install holds the org, through the Salesforce record with this ID. */
  | { type: 'org-held'; id: string }
  | { type: 'step-started'; step: string }
  | { type: 'write-sent'; step: string; id: string; method: string; path: string }
  /** `refused` means that the write did nothing, so the step may be repeated as far as this write goes. */
  | { type: 'write-answered'; id: string; status: number; refused?: true }
  | { type: 'step-done'; step: string; data?: Record<string, unknown> }
  /** `ignored` means the install goes on without the step, and `cancelled` that someone stopped it. */
  | { type: 'step-failed'; step: string; message: string; ignored?: true; cancelled?: true }
  /** A person looked at the org and decided about an interrupted step. */
  | { type: 'step-settled'; step: string; done: boolean; reason: string }
  /** A nested flow failed, and starts again from its first step. */
  | { type: 'flow-retrying'; path: string }
  /** A nested flow failed, and the install goes on without the rest of it. */
  | { type: 'flow-failed'; path: string; message: string }
  /** The install goes on after this step failed. The flows around it start again, so their hooks run again. */
  | { type: 'continued'; at: string }

export interface InstallLog {
  read(): Promise<InstallEvent[]>
  /** Resolves only once the event is saved. */
  append(event: InstallEvent): Promise<void>
}

/** `failed` means that the step failed and the install went on without it. */
export type StepState = 'ready' | 'done' | 'skipped' | 'failed' | 'interrupted' | 'stuck'

/** Whether the install is past a step in this state. */
export const isPast = (state: StepState) => state === 'done' || state === 'skipped' || state === 'failed'

/** How often a step may start without finishing or failing before a person must look. */
export const maxStarts = 3

/** Whether a path names this step, a flow around it, or the whole release, which is the empty path. */
export const covers = (path: string, step: string) => path === '' || path === step || step.startsWith(path + '/')

/** The events that still count. A flow that starts again forgets what happened in it. */
export function current(events: readonly InstallEvent[]): InstallEvent[] {
  let kept: InstallEvent[] = []
  for (const event of events) {
    if (event.type === 'flow-retrying') kept = without(kept, path => path !== event.path && covers(event.path, path))
    if (event.type === 'continued') kept = without(kept, path => inHookAround(path, event.at))
    kept.push(event)
  }
  return kept
}

const without = (events: InstallEvent[], forgotten: (path: string) => boolean) => events.filter(event => {
  const path = 'step' in event ? event.step : 'path' in event ? event.path : undefined
  return path === undefined || !forgotten(path)
})

/** Whether a path is inside a hook that a flow around `step` runs each time the flow starts. */
function inHookAround(path: string, step: string): boolean {
  const names = path.split('/')
  return names.some((name, index) => repeatedHook(name) && covers(names.slice(0, index).join('/'), step))
}

/** Where a step stands. `interrupted` means it may have changed the org and did not finish, and `stuck` that it stopped `maxStarts` times in a row. */
export function stepState(events: readonly InstallEvent[], step: string): StepState {
  let state: StepState = 'ready'
  let starts = 0
  let failed = false
  /** The writes that may have changed the org. */
  const writes = new Set<string>()
  for (const event of current(events)) {
    if (event.type === 'write-answered' && event.refused && writes.delete(event.id) && !writes.size && state === 'interrupted') state = 'ready'
    if (event.type === 'left-out' && state === 'ready' && event.steps.includes(step)) state = 'skipped'
    if (event.type === 'put-back' && state === 'skipped' && event.steps.includes(step)) state = 'ready'
    if (event.type === 'checked' && event.skip.some(path => covers(path, step))) state = 'skipped'
    if (event.type === 'condition' && !event.met && covers(event.path, step)) state = 'skipped'
    if (event.type === 'flow-failed' && covers(event.path, step) && !isPast(state)) state = failed ? 'failed' : 'skipped'
    if (!('step' in event) || event.step !== step) continue
    failed = event.type === 'step-failed'
    if (event.type === 'step-started') starts++
    if (event.type === 'step-failed' || event.type === 'step-settled') starts = 0
    if (event.type === 'write-sent') {
      writes.add(event.id)
      state = 'interrupted'
    }
    if (event.type === 'step-done') state = 'done'
    if (event.type === 'step-failed' && event.ignored) state = 'failed'
    if (event.type === 'step-settled') {
      writes.clear()
      state = event.done ? 'done' : 'ready'
    }
  }
  return starts >= maxStarts && !isPast(state) ? 'stuck' : state
}

/** The step whose failure ended the last run. */
export function failedAt(events: readonly InstallEvent[]): string | undefined {
  let step: string | undefined
  for (const event of current(events)) {
    if (event.type === 'step-failed' && !event.ignored && !event.cancelled) step = event.step
    if (event.type === 'continued' || event.type === 'flow-failed' && step !== undefined && covers(event.path, step)) step = undefined
  }
  return step
}

/** The steps that the admin chose to leave out. */
export function leftOut(events: readonly InstallEvent[]): string[] {
  const steps = new Set<string>()
  for (const event of events) {
    if (event.type === 'left-out') event.steps.forEach(step => steps.add(step))
    if (event.type === 'put-back') event.steps.forEach(step => steps.delete(step))
  }
  return [...steps]
}

/** How many of a step's writes got no answer, so Salesforce may or may not have made them. */
export function unanswered(events: readonly InstallEvent[], step: string): number {
  const answered = new Set(events.flatMap(event => event.type === 'write-answered' ? [event.id] : []))
  return events.filter(event => event.type === 'write-sent' && event.step === step && !answered.has(event.id)).length
}

export function fileLog(path: string): InstallLog {
  return {
    async read() {
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      // A crash can cut the last line short. That event was never confirmed, so nothing relied on it.
      const whole = text.slice(0, text.lastIndexOf('\n') + 1)
      if (whole !== text) await truncate(path, Buffer.byteLength(whole))
      return whole.split('\n').filter(Boolean).map(line => JSON.parse(line) as InstallEvent)
    },
    async append(event) {
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, JSON.stringify(event) + '\n', { flush: true })
    },
  }
}
