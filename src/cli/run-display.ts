import { basename } from 'node:path'
import { taskClassMetadata, type FlowRunResult, type FlowStepResult, type PlanStep, type TaskResult } from '@db-lyon/flowkit'
import type { Project, RunOptions } from '../project.js'
import { NimbaError, type Diagnostic } from '../errors.js'
import { builtInTasks } from '../tasks/index.js'
import { taskRecovery } from '../recovery/task.js'
import type { FlowOutputs, SelectOutputs } from './flow-outputs.js'
import type { Step } from './run-events.js'
import { RunOutput, type FixFlags, type OutputFlags } from './run-output.js'
import { duration } from './run-style.js'
import { isDebugging, runOptions } from './terminal.js'

type CommandRun = OutputFlags & FixFlags & { project: Project; kind: 'flow' | 'task'; name: string; org?: string; prompt: boolean; select?: SelectOutputs }

/** A CLI process runs one command. Listen before scratch org creation, which can raise the same warning twice. */
export async function salesforceWarnings(output: RunOutput) {
  const { Lifecycle } = await import('@salesforce/core/lifecycle')
  const seen = new Set<string>()
  Lifecycle.getInstance().onWarning(async warning => {
    if (!seen.has(warning)) output.logger.warn(warning)
    seen.add(warning)
  })
}

export async function showRun<T extends FlowRunResult | TaskResult>(command: CommandRun, run: (options: RunOptions) => Promise<T>): Promise<T> {
  const { project, kind, name, org, prompt } = command
  const display = new RunDisplay(project, new RunOutput(command))
  const { output } = display
  const started = Date.now()
  const title = String(project.config.project.name || basename(project.directory))
  output.emit({ event: 'run.start', project: title, name, kind, org })
  const description = kind === 'flow' && project.config.flows[name]?.description
  if (description) output.detail(description)
  let steps: FlowStepResult[] = []
  try {
    if (org || project.orgs.default) await salesforceWarnings(output)
    const options = runOptions(org, { prompt })
    const recovery = taskRecovery(project, { enabled: command.fix, mode: command.analyze ? 'analyze' : undefined }, event => output.emit(event))
    const result = await run({ ...options, recovery, logger: output.logger, progress: display.progress, confirm: identity => {
      output.beforePrompt()
      return options.confirm!(identity)
    } })
    if ('steps' in result) {
      steps = result.steps
      for (const { phase, name, error } of result.hookErrors ?? []) output.detail(`${phase} · ${name} · ${error.message}`, 'error')
      if (result.rollback) {
        const { attempted, succeeded, errors } = result.rollback
        output.detail(`Rollback · ${succeeded}/${attempted} succeeded`, errors.length ? 'error' : 'info')
        for (const { taskName, error } of errors) output.detail(`${taskName} · ${error.message}`, 'error')
      }
    }
    const outputs = result.success && 'steps' in result ? command.select?.(steps) : undefined
    display.finish(name, result.success, Date.now() - started, steps, result.error?.message, 'data' in result ? result.data : undefined, outputs)
    return result
  } catch (error) {
    display.finish(name, false, Date.now() - started, steps, error instanceof Error ? error.message : String(error))
    throw error
  }
}

function diagnostic(error?: Error): Diagnostic[] {
  if (!(error instanceof NimbaError) || !error.diagnostic) return [{ code: 'TASK_FAILED' }]
  // The artifact reader treats an empty list as incomplete. Never send a partial list.
  return error.diagnostic.length <= 32 ? error.diagnostic : []
}

export class RunDisplay {
  private readonly stack: (Step & { plan?: PlanStep })[] = []

  constructor(private readonly project: Project, readonly output: RunOutput) {}

  /** Keep the setup plan inside its scratch org phase, including nested flows. */
  parent(step?: Step) {
    this.stack.length = 0
    if (step) this.stack.push(step)
    this.output.focus(step)
  }

  readonly progress: NonNullable<RunOptions['progress']> = {
    connected: (name, { username, kind, orgId }) => {
      this.output.emit({ event: 'org', name, username, kind, orgId })
    },
    beforeRun: async (name, steps) => {
      this.output.emit({ event: 'plan', name, steps: steps.map(step => this.step(step)) })
    },
    beforeStep: async step => this.start(step),
    afterStep: async (step, result) => this.end(step, result),
    beforeRetry: (step, attempt, delay) => {
      this.output.detail(`Retrying ${step.name} in ${duration(delay)} · attempt ${attempt + 1}`, 'warn')
    },
  }

  private step(step: PlanStep): Step {
    const path = [this.stack.at(-1)?.path, step.runTask ? undefined : step.stepNumber].filter(n => n !== undefined && n !== '').join('/')
    return { path, kind: step.type, name: step.name, depth: this.stack.length }
  }

  private start(step: PlanStep) {
    const flow = step.type === 'flow'
    const { config } = this.project
    const task = flow ? undefined : config.tasks[step.name]
    const classPath = task?.class_path
    const description = flow ? config.flows[step.name]?.description
      : task?.description ?? (classPath && classPath !== 'nimba.Shell' && taskClassMetadata(builtInTasks[classPath]).description)
    const current = this.step(step)
    const interactive = Boolean(step.options?.interactive ?? task?.options?.interactive)
    this.output.emit({ event: 'step.start', ...current, classPath, interactive })
    this.stack.push({ ...current, plan: step })
    this.output.focus(current)
    if (flow) {
      const children: Step[] = []
      for (const [number, child] of Object.entries(config.flows[step.name]?.steps ?? {})) {
        const name = child.flow ?? child.task
        if (name) children.push({ name, kind: child.flow ? 'flow' : 'task', path: current.path + '/' + number, depth: this.stack.length })
      }
      this.output.emit({ event: 'plan', name: step.name, steps: children })
    }
    if (description) this.output.detail(description)
    if (step.when !== undefined) this.output.detail(`Matched  ${condition(step.when)}`)
    if (isDebugging()) {
      const names = Object.keys({ ...task?.options, ...step.options })
      if (names.length) this.output.detail(`Configured options  ${names.join(', ')}`)
    }
  }

  private end(step: PlanStep, result: FlowStepResult) {
    // A skipped step or a condition that threw reaches afterStep without a matching beforeStep.
    if (this.stack.at(-1)?.plan === step) this.stack.pop()
    const status = result.skipped ? 'skipped' : result.result?.success ? 'done' : step.ignore_failure ? 'ignored' : 'failed'
    const error = result.result?.error
    this.output.emit({ event: 'step.end', ...this.step(step), status, durationMs: result.duration, attempts: result.attempts,
      diagnostic: status === 'failed' && step.type === 'task' ? diagnostic(error) : undefined,
      reason: result.skipped ? skipReason(step, result) : error?.message.replace(/:\s*$/, '.') })
    this.output.focus(this.stack.at(-1))
  }

  finish(name: string, success: boolean, elapsed: number, steps: FlowStepResult[], error?: string, data?: unknown, outputs?: FlowOutputs) {
    // Count final outcomes only. A retry can run an entire nested flow again.
    const totals = { done: 0, skipped: 0, failed: 0, ignored: 0 }
    function count(step: FlowStepResult) {
      if (step.skipped) totals.skipped++
      else if (step.ignoredFailure) totals.ignored++
      else if (step.nestedSteps?.length) step.nestedSteps.forEach(count)
      else if (!step.result?.success) totals.failed++
      else if (step.type === 'task') totals.done++
    }
    steps.forEach(count)
    this.output.emit({ event: 'run.end', name, success, durationMs: elapsed, counts: totals, error, data, outputs })
  }
}

function condition(when: string | boolean) {
  return String(when).replace(/(['"])(?:\\.|(?!\1).)*\1/g, '[value]')
}

function skipReason(step: PlanStep, result: FlowStepResult) {
  if (result.skipReason === 'when') return typeof step.when === 'string' ? `Condition was false  ·  ${condition(step.when)}` : 'Condition was false.'
  if (result.skipReason === 'check') return result.checks?.find(check => check.action === 'skip')?.message ?? 'Skipped by a check.'
  return step.name === 'None' ? 'Disabled in the flow definition.' : 'Marked to skip.'
}
