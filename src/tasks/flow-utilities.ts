import { setTimeout as sleep } from 'node:timers/promises'
import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { noFiles, type Installable } from './installable.js'

export class Sleep extends BaseTask<{ seconds?: number }> {
  static override description = 'Wait before the next step.'
  static override optionsSchema: OptionSpecs = { seconds: { type: 'number', minimum: 0, default: 5, description: 'How long to wait.' } }
  static installable: Installable = { files: noFiles, repeatable: true }
  get taskName() { return 'Sleep' }

  async execute(): Promise<TaskResult> {
    await sleep((this.options.seconds ?? 5) * 1000, undefined, { signal: this.ctx.signal })
    return { success: true }
  }
}

export class LogLine extends BaseTask<{ line: string; level?: 'debug' | 'info' | 'warn' | 'error'; format_vars?: Record<string, unknown> }> {
  static override description = 'Write a line to the log.'
  static override optionsSchema: OptionSpecs = {
    line: { type: 'string', required: true, description: 'The text to write. {name} stands for a value in format_vars.' },
    level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'], default: 'info', description: 'The log level.' },
    format_vars: { type: 'object', description: 'Values for the names in line.' },
  }
  static installable: Installable = { files: noFiles, repeatable: true }
  get taskName() { return 'LogLine' }

  async execute(): Promise<TaskResult> {
    const { line, level = 'info', format_vars: values = {} } = this.options
    this.logger[level](line.replace(/\{(\w+)\}/g, (token, name: string) => name in values ? String(values[name]) : token))
    return { success: true }
  }
}
