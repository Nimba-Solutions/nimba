import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { noFiles, type Installable } from './installable.js'

const anything: OptionSpecs[string]['type'] = ['string', 'number', 'boolean', 'array', 'object']

export class PassOptionAsResult extends BaseTask<{ result: unknown }> {
  static override description = 'Give a value to the steps after this one, as result.'
  static override optionsSchema: OptionSpecs = { result: { type: anything, required: true, description: 'The value.' } }
  static override outputs = { result: { type: anything, description: 'The value.' } }
  static installable: Installable = { files: noFiles, repeatable: true }
  get taskName() { return 'PassOptionAsResult' }
  async execute(): Promise<TaskResult> { return { success: true, data: { result: this.options.result } } }
}

export class PassOptionAsReturnValue extends BaseTask<{ key: string; value: unknown }> {
  static override description = 'Give a value to the steps after this one, under a name of your choice.'
  static override optionsSchema: OptionSpecs = {
    key: { type: 'string', required: true, description: 'The name.' },
    value: { type: anything, required: true, description: 'The value.' },
  }
  static installable: Installable = { files: noFiles, repeatable: true }
  get taskName() { return 'PassOptionAsReturnValue' }
  async execute(): Promise<TaskResult> { return { success: true, data: { [this.options.key]: this.options.value } } }
}
