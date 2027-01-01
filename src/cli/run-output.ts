import { stripVTControlCharacters } from 'node:util'
import type { Logger } from '@db-lyon/flowkit'
import { Option, type Command } from 'commander'
import { redact } from '../services/redact.js'
import type { Level, RunEvent, Step } from './run-events.js'
import { logMessage } from './run-log.js'
import { RunTerminal } from './run-terminal.js'
import { isDebugging, print } from './terminal.js'

export type OutputFlags = { quiet?: boolean; verbose?: boolean; json?: boolean }

export type FixFlags = { fix?: boolean; analyze?: boolean }

export function fixOptions(command: Command) {
  return command.option('--fix', 'diagnose task failures and apply verified Apex fixes for scratch orgs')
    .option('--no-fix', 'disable automatic fixes and diagnosis for this run')
    .addOption(new Option('--analyze', 'diagnose task failures without changing files').conflicts('fix'))
}

export function runCommand(command: Command) {
  return command
    .addOption(new Option('--quiet', 'show top-level results, warnings and failures').conflicts(['verbose', 'debug', 'json']))
    .addOption(new Option('--verbose', 'show timestamps, step paths, task classes and conditions').conflicts('json'))
    .option('--json', 'write one JSON event per line to stdout')
}

export class RunOutput {
  private readonly history = new RunTerminal('verbose', logMessage)
  private readonly terminal?: RunTerminal
  private path?: string

  constructor(flags: OutputFlags) {
    if (!flags.json) this.terminal = new RunTerminal(flags.quiet ? 'quiet' : flags.verbose || isDebugging() ? 'verbose' : 'default')
  }

  emit(event: RunEvent) {
    const now = new Date()
    this.history.render(event, now)
    if (this.terminal) this.terminal.render(event, now)
    else print(JSON.stringify({ time: now.toISOString(), ...event }, (_, value: unknown) =>
      typeof value === 'string' ? redact(stripVTControlCharacters(value)) : value))
  }

  focus(step?: Step) {
    this.path = step?.path
  }

  beforePrompt() {
    this.terminal?.clear()
  }

  detail(message: string, level: Level = 'verbose', progress?: number) {
    this.emit({ event: 'message', level, message: redact(message.trimEnd()), progress, path: this.path })
  }

  readonly logger: Logger = {
    info: (...parts) => this.message(parts, 'info'),
    warn: (...parts) => this.message(parts, 'warn'),
    error: (...parts) => this.message(parts, 'error'),
    debug: (...parts) => { if (isDebugging()) this.message(parts, 'debug') },
    child: bindings => bindings.component === 'flow-runner' ? this.runner : this.logger,
  }

  // Flowkit reports task starts, retries and ignored failures through both its logger and its hooks.
  private readonly runner: Logger = {
    ...this.logger,
    info: (...parts) => {
      const [fields] = parts
      if (fields && typeof fields === 'object' && 'task' in fields) {
        if (!('type' in fields) || ('step' in fields && Number(fields.step) >= 0)) return
      }
      this.message(parts, 'info')
    },
  }

  private message(parts: unknown[], level: Level) {
    const text = parts.filter(part => typeof part === 'string').join(' ')
    const extra = parts[1]
    const progress = extra && typeof extra === 'object' && 'deployProgress' in extra ? extra.deployProgress : undefined
    if (!text) return
    const summary = extra && typeof extra === 'object' && 'summary' in extra && typeof extra.summary === 'string'
      ? redact(extra.summary) : undefined
    const appendSummary = !!extra && typeof extra === 'object' && 'appendSummary' in extra && extra.appendSummary === true
    this.emit({ event: 'message', level, message: redact(text.trimEnd()), path: this.path, summary, appendSummary,
      progress: typeof progress === 'number' && Number.isFinite(progress) ? progress : undefined })
  }
}
