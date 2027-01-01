import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { namespaceOption, type Namespace } from '../datasets/org-names.js'
import { orgSchema, type OrgField } from '../datasets/org-schema.js'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { pairsOption, listOption, toList, type Pairs, type List } from '../options.js'
import type { Row } from '../salesforce/org.js'
import { incomplete, isAnswered, isComplete, logFailures, report, type DataApi, type WriteReport } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { runSnowfakery } from './run-snowfakery.js'
import { OrgTask } from './task.js'

type Options = { object: string; where?: string; fields?: List; recipe: string; recipe_options?: Pairs; api?: DataApi; ignore_row_errors?: boolean; namespace_inject?: Namespace }

export class UpdateData extends OrgTask<Options> {
  static override description = 'Update records with the values that a Snowfakery recipe works out for each one.'
  static override optionsSchema: OptionSpecs = {
    object: { type: 'string', required: true, description: 'The object whose records to update.' },
    where: { type: 'string', description: 'A SOQL condition that chooses the records, without the word WHERE.' },
    fields: listOption('Fields that the recipe can read, as input.FieldName.'),
    recipe: { type: 'string', required: true, description: 'The recipe that runs for each record.' },
    recipe_options: pairsOption('Values for the options of the recipe, as YAML or as text such as "weight:10,color:purple".'),
    api: { type: 'string', enum: ['rest', 'bulk', 'smart'], default: 'smart', description: 'The API to update through. smart picks one by the number of records.' },
    ignore_row_errors: { type: 'boolean', default: false, description: 'Succeed when Salesforce refuses to update a record, and log each one with the reason.' },
    namespace_inject: namespaceOption,
  }
  static override outputs = { writes: { type: 'array' as const, description: 'The IDs of the updated records and what went wrong.' } }

  async execute(): Promise<TaskResult> {
    const { where, api, namespace_inject } = this.options
    const { findObject, fieldFinder } = await orgSchema(this.org, namespace_inject)
    const object = findObject(this.options.object)
    if (!object) throw new NimbaError('OBJECT_NOT_FOUND', `The org has no object named ${this.options.object}.`)
    const find = await fieldFinder(object)
    const field = (name: string): OrgField => {
      const found = find(name)
      if (!found) throw new NimbaError('FIELD_NOT_FOUND', `${object} has no field named ${name}.`)
      return found
    }
    const names = toList(this.options.fields)
    const inputs = names.map(name => field(name).name)
    const records = await this.org.query<{ Id: string } & Row>(`SELECT ${[...new Set(['Id', ...inputs])].join(', ')} FROM ${object}${where ? ` WHERE ${where}` : ''}`)
    const writes: WriteReport[] = []
    if (records.length) {
      const input = [['Oid', ...names], ...records.map(record => [record.Id, ...inputs.map(name => record[name])])]
      const rows = await this.generate(input)
      if (rows.length !== records.length || rows.some(({ Oid }, index) => Oid !== records[index]!.Id)) {
        throw new NimbaError('INVALID_RECIPE', `The recipe has to make one record for each of the ${records.length} ${object} records, and it made ${rows.length}. Nothing was updated.`)
      }
      const updates = rows.map(({ Oid, ...values }) => ({ Id: Oid, ...Object.fromEntries(Object.entries(values).map(([name, value]) => [field(name).name, value])) }))
      const write = { object, operation: 'update' as const, records: updates, api }
      writes.push(report(write, await writeRecords(this.org, write, this.ctx.signal), records.map(({ Id }) => Id)))
    }
    const { ignore_row_errors: ignore } = this.options
    if (ignore) for (const write of writes) logFailures(write, this.logger)
    if (!(ignore ? isAnswered : isComplete)(writes)) return { success: false, data: { writes }, error: incomplete(writes, this.logger) }
    this.logger.info(`Updated ${writes[0]?.written.length ?? 0} ${object} record(s).`)
    return { success: true, data: { writes } }
  }

  /** The values the recipe gives each input row, without the columns that Snowfakery adds for itself. */
  private generate(input: readonly unknown[][]): Promise<Row[]> {
    return inTemporaryFolder(async folder => {
      const [csv, json] = [join(folder, 'input.csv'), join(folder, 'output.json')]
      await writeFile(csv, input.map(row => row.map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',') + '\n').join(''))
      await runSnowfakery(this.ctx, this.options.recipe, this.options.recipe_options,
        ['--update-input-file', csv, '--update-passthrough-fields', 'Oid', '--output-format', 'json', '--output-file', json])
      const rows: Row[] = JSON.parse(await readFile(json, 'utf8'))
      return rows.map(row => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'id' && !name.startsWith('_'))))
    })
  }
}
