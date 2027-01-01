import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { nameFinder, namespaceFor, namespaceOptions, type NamespaceOptions } from '../datasets/org-names.js'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import { incomplete, isAnswered, isComplete, logFailures, report, type DataApi, type WriteReport } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = { objects: List; where?: string; hardDelete?: boolean; api?: DataApi; ignore_row_errors?: boolean } & NamespaceOptions

export class DeleteData extends OrgTask<Options> {
  static override description = 'Delete every record of some objects, or the records that match a condition.'
  static override optionsSchema: OptionSpecs = {
    objects: listOption('The objects to delete records from, in order.', true),
    where: { type: 'string', description: 'A SOQL condition, without the word WHERE. Works with one object only.' },
    hardDelete: { type: 'boolean', default: false, description: 'Skip the Recycle Bin. Needs the Bulk API Hard Delete permission.' },
    api: { type: 'string', enum: ['rest', 'bulk', 'smart'], default: 'smart', description: 'The API to delete through. smart picks one by the number of records.' },
    ignore_row_errors: { type: 'boolean', default: false, description: 'Go on when Salesforce refuses to delete a record, and log each one with the reason.' },
    ...namespaceOptions,
  }
  static override outputs = { writes: { type: 'array' as const, description: 'For each object, the IDs that were deleted and what went wrong.' } }

  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { where, hardDelete, api, ignore_row_errors: ignore } = this.options
    const names = toList(this.options.objects)
    if (!names.length) throw new NimbaError('INVALID_OPTIONS', 'Name at least one object.')
    if (names.length > 1 && where) throw new NimbaError('INVALID_OPTIONS', 'Use where with one object only.')
    const { sobjects } = await this.org.connection.describeGlobal()
    const find = nameFinder(sobjects.map(object => object.name), namespaceFor(this.options))
    const objects = names.map(name => {
      const found = find(name)
      if (!found) throw new NimbaError('OBJECT_NOT_FOUND', `The org has no object named ${name}.`)
      return found
    })
    const writes: WriteReport[] = []
    for (const object of objects) {
      const records = await this.org.query<{ Id: string }>(`SELECT Id FROM ${object}${where ? ` WHERE ${where}` : ''}`)
      const write = { object, operation: hardDelete ? 'hardDelete' as const : 'delete' as const, records: records.map(({ Id }) => ({ Id })), api }
      const done = report(write, await writeRecords(this.org, write, this.ctx.signal), records.map(({ Id }) => Id))
      writes.push(done)
      if (ignore) logFailures(done, this.logger)
      if (!(ignore ? isAnswered : isComplete)([done])) return { success: false, data: { writes }, error: incomplete(writes, this.logger) }
      this.logger.info(`Deleted ${done.written.length} ${object} record(s).`)
    }
    return { success: true, data: { writes } }
  }
}
