import { basename } from 'node:path'
import type { FlowStepResult } from '@db-lyon/flowkit'
import type { OrgRun, ProjectOrgs } from '../orgs/project-orgs.js'
import type { Project } from '../project.js'
import { RunDisplay, salesforceWarnings } from './run-display.js'
import type { Step } from './run-events.js'
import { RunOutput, type OutputFlags } from './run-output.js'
import { print, runOptions } from './terminal.js'

/** Preserve the single-line result that scripts read. Actions already displays stderr beside stdout. */
export function scriptResult(flags: OutputFlags, line: string) {
  if (!flags.json && !flags.quiet && !process.stdout.isTTY && process.env.GITHUB_ACTIONS !== 'true') print(line)
}

/** Shell scripts and browser URLs own stdout, even if the project first needs to create an org. */
export async function orgUsername(project: Project | undefined, orgs: ProjectOrgs, name: string): Promise<string> {
  if (!project || !orgs.isScratch(name)) return orgs.username(name)
  return showOrgRun(project, `Prepare ${name}`, {}, run => orgs.username(name, run))
}

export async function showOrgRun<T>(project: Project, name: string, flags: OutputFlags, work: (run: OrgRun) => Promise<T>): Promise<T> {
  const output = new RunOutput(flags)
  const display = new RunDisplay(project, output)
  const phases = new ScratchPhases(display)
  const started = Date.now()
  output.emit({ event: 'run.start', project: String(project.config.project.name || basename(project.directory)), name, kind: 'task' })
  try {
    await salesforceWarnings(output)
    const options = runOptions(undefined)
    const result = await work({
      ...options, logger: output.logger, progress: phases.progress, scratch: phases.scratch,
      confirm: identity => {
        output.beforePrompt()
        return options.confirm!(identity)
      },
    })
    phases.end()
    display.finish(name, true, Date.now() - started, phases.steps)
    return result
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    phases.end(reason)
    display.finish(name, false, Date.now() - started, phases.steps, reason)
    throw error
  }
}

class ScratchPhases {
  readonly steps: FlowStepResult[] = []
  private setup?: FlowStepResult[]
  private active?: Step
  private started = 0
  private number = 0

  constructor(private readonly display: RunDisplay) {}

  get progress(): OrgRun['progress'] {
    const hooks = this.display.progress
    return {
      ...hooks,
      afterRun: async result => { this.setup = result.steps },
    }
  }

  readonly scratch: NonNullable<OrgRun['scratch']> = event => {
    const { output } = this.display
    switch (event.phase) {
      case 'request':
        this.start('Request scratch org', 'task')
        output.logger.info(event.detail, { summary: event.detail })
        break
      case 'waiting':
        output.detail(`Request ${event.requestId} · ${event.status}`)
        output.logger.info(event.status === 'New' ? 'Queued' : 'Creating org')
        break
      case 'settings': this.start('Sign in and apply settings', 'task'); break
      case 'ready': {
        const expiry = `Expires ${event.expires}`
        output.logger.info(expiry, { summary: expiry })
        this.end()
        break
      }
      case 'setup': this.start(event.flow, 'flow'); break
    }
  }

  private start(name: string, kind: Step['kind']) {
    this.end()
    this.started = Date.now()
    this.active = { name, kind, path: String(++this.number), depth: 0 }
    this.display.output.emit({ event: 'step.start', ...this.active })
    this.display.parent(this.active)
  }

  end(reason?: string) {
    if (!this.active) return
    const duration = Date.now() - this.started
    const success = reason === undefined
    this.display.output.emit({ event: 'step.end', ...this.active, status: success ? 'done' : 'failed', durationMs: duration, reason })
    this.steps.push({ stepNumber: this.number, name: this.active.name, type: this.active.kind, duration,
      skipped: false, result: { success }, nestedSteps: this.setup })
    this.display.parent()
    this.active = undefined
  }
}
