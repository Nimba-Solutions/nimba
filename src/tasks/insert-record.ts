import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { pairsOption, toPairs, type Pairs } from '../options.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = { object: string; values: Pairs; tooling?: boolean }

export class InsertRecord extends OrgTask<Options> {
  static override description = 'Insert one record.'
  static override optionsSchema: OptionSpecs = {
    object: { type: 'string', required: true, description: 'The API name of the object.' },
    values: pairsOption('Field names and values, as YAML or as text such as "Name:Acme,Type:Partner".', true),
    tooling: { type: 'boolean', default: false, description: 'Insert through the Tooling API.' },
  }
  static override outputs = { id: { type: 'string' as const, description: 'The ID of the record.' } }
  static installable: Installable = { files: noFiles, repeatable: false }

  async execute(): Promise<TaskResult> {
    const { object, tooling } = this.options
    const { connection } = this.org
    const result = await (tooling ? connection.tooling : connection).sobject(object).create(toPairs(this.options.values))
    if (!result.success) throw new NimbaError('INSERT_FAILED', result.errors.map(error => error.message).join(' '))
    this.logger.info(`Inserted ${object} ${result.id}.`)
    return { success: true, data: { id: result.id } }
  }
}
