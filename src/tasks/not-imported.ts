import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'

/** Stands where a project changed a built-in task in a way the import could not carry over. */
export class NotImported extends BaseTask<{ reason: string }> {
  static override description = 'Fails, because the import could not convert this task.'
  static override optionsSchema: OptionSpecs = { reason: { type: 'string', required: true, description: 'Why it did not convert.' } }
  get taskName() { return 'NotImported' }

  async execute(): Promise<TaskResult> {
    throw new NimbaError('NOT_IMPORTED', `The import could not convert this task: ${this.options.reason}. Define it in nimba.yml.`)
  }
}
