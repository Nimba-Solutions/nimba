import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'

export class RetrieveTasks extends BaseTask<{ group_name: string }> {
  static override description = 'The names of the tasks in a group.'
  static override optionsSchema: OptionSpecs = { group_name: { type: 'string', required: true, description: 'The name of the group.' } }
  static override outputs = { result: { type: 'array' as const, description: 'The names, in alphabetical order.' } }
  get taskName() { return 'RetrieveTasks' }

  async execute(): Promise<TaskResult> {
    const { group_name: group } = this.options
    const names = Object.entries(this.ctx.taskDefinitions ?? {}).filter(([, task]) => task.group === group).map(([name]) => name).sort()
    if (!names.length) throw new NimbaError('GROUP_NOT_FOUND', `The project has no tasks in a group named ${group}.`)
    for (const name of names) this.logger.info(name)
    return { success: true, data: { result: names } }
  }
}
