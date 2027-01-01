import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Logger, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { planCapture, type CaptureStep } from '../datasets/capture-plan.js'
import { datasetScript, isEmpty, runInFile, sqliteFile, type LocalRow, type LocalTable } from '../datasets/dataset.js'
import { readMapping, type Mapping } from '../datasets/mapping.js'
import { namespaceFor, namespaceOptions, type NamespaceOptions } from '../datasets/org-names.js'
import { recordTypesOf, type MatchRules } from '../datasets/org-schema.js'
import { addDays, daysBetween, isDate, today } from '../datasets/relative-dates.js'
import { NimbaError } from '../errors.js'
import type { Org, Row } from '../salesforce/org.js'
import { OrgTask } from './task.js'

type Options = { mapping?: string; sql_path?: string; database_url?: string; drop_missing_schema?: boolean } & NamespaceOptions
type Captured = { step: CaptureStep; records: Row[] }

export class ExtractDataset extends OrgTask<Options> {
  static override description = 'Capture records from the org in a dataset that load_dataset can load.'
  static override optionsSchema: OptionSpecs = {
    mapping: { type: 'string', default: 'datasets/mapping.yml', description: 'The file that maps tables to objects.' },
    sql_path: { type: 'string', default: 'datasets/sample.sql', description: 'The SQL script to write the records to.' },
    database_url: { type: 'string', description: 'A SQLite database to add the records to instead, as sqlite:///path/to/file.db.' },
    drop_missing_schema: { type: 'boolean', default: false, description: 'Leave out the objects and fields that the org lacks, and log each one. Otherwise, one that is missing stops the capture.' },
    ...namespaceOptions,
  }
  static override outputs = { captured: { type: 'object' as const, description: 'How many records each step of the mapping captured.' } }

  async execute(): Promise<TaskResult> {
    const { mapping = 'datasets/mapping.yml', sql_path = 'datasets/sample.sql', database_url, drop_missing_schema } = this.options
    const { projectDir } = this.ctx
    const database = database_url && sqliteFile(database_url, projectDir)
    const drop = drop_missing_schema ? (text: string) => this.logger.warn(text) : undefined
    const records = await captureRecords(this.org, readMapping(resolve(projectDir, mapping)), this.logger, { namespace: namespaceFor(this.options), drop })
    const { script, captured } = await datasetOf(this.org, withoutLooseLookups(records, () => false, this.logger, lookup => lookup.mayPointOutside))
    if (database) runInFile(database, script)
    else {
      const file = resolve(projectDir, sql_path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, script)
    }
    return { success: true, data: { captured } }
  }
}

/** Read the records that a mapping describes. */
export async function captureRecords(org: Org, mapping: Mapping, logger: Logger, rules?: MatchRules): Promise<Captured[]> {
  const captured: Captured[] = []
  for (const step of await planCapture(org, mapping, rules)) {
    const records = await org.query(step.soql)
    logger.info(`${step.name}: captured ${records.length} ${step.object} record(s).`)
    captured.push({ step, records })
  }
  return captured
}

/**
 * Clear the lookups that point outside the dataset. A record that cannot do without one is left out, and so is each record that needs that record.
 * `mayClear` chooses the lookups to look at.
 */
export function withoutLooseLookups(
  captured: readonly Captured[], isRequired: (object: string, field: string) => boolean, logger: Logger, mayClear: (lookup: CaptureStep['lookups'][number]) => boolean = () => true,
): Captured[] {
  let kept = [...captured]
  const looseIn = (all: readonly Captured[]) => {
    const ids = new Map(all.map(({ step, records }) => [step.table, new Set(records.map(({ Id }) => Id))]))
    return (record: Row, lookup: CaptureStep['lookups'][number]) => {
      const { field, tables } = lookup
      return mayClear(lookup) && !isEmpty(record[field]) && !tables.some(table => ids.get(table)?.has(record[field] as string))
    }
  }
  for (let before = -1, count = 0; before !== count;) {
    before = count
    const isLoose = looseIn(kept)
    kept = kept.map(({ step, records }) => {
      const needed = step.lookups.filter(({ field }) => isRequired(step.object, field))
      return { step, records: records.filter(record => !needed.some(lookup => isLoose(record, lookup))) }
    })
    count = kept.reduce((total, { records }) => total + records.length, 0)
  }
  const isLoose = looseIn(kept)
  return kept.map(({ step, records }, index) => {
    const lost = captured[index]!.records.length - records.length
    if (lost) logger.warn(`${step.name}: left out ${lost} record(s), because each must point to a record that the dataset does not have.`)
    for (const lookup of step.lookups) {
      const loose = records.filter(record => isLoose(record, lookup)).length
      if (loose) logger.warn(`${step.name}: cleared ${lookup.field} in ${loose} record(s), because it points to a record that the dataset does not have.`)
    }
    return { step, records: records.map(record => ({ ...record, ...Object.fromEntries(step.lookups.filter(lookup => isLoose(record, lookup)).map(({ field }) => [field, null])) })) }
  })
}

/** Turn the records into a SQL script. Also returns how many records each step has. */
export async function datasetOf(org: Org, captured: readonly Captured[]): Promise<{ script: string; captured: Record<string, number> }> {
  const recordTypes = await Promise.all(captured.filter(({ step }) => step.recordTypes).map(({ step }) => recordTypeTable(org, step)))
  return { script: datasetScript([...tables(captured), ...recordTypes]), captured: Object.fromEntries(captured.map(({ step, records }) => [step.name, records.length])) }
}

/** The names of the record types, because another org gives them other IDs. */
async function recordTypeTable(org: Org, { object, table, persons }: CaptureStep): Promise<LocalTable> {
  const types = await recordTypesOf(org, object, persons)
  return {
    name: `${table}_rt_mapping`, key: 'record_type_id', columns: ['record_type_id', 'developer_name', 'is_person_type'],
    rows: types.map(type => ({ record_type_id: type.Id, developer_name: type.DeveloperName, is_person_type: type.IsPersonType ? 1 : 0 })),
  }
}

/** Turn records into rows. Each gets an ID of its own, such as Account-1, and a lookup holds the ID of the row it points to. */
function tables(captured: readonly Captured[]): LocalTable[] {
  const localIds = new Map(captured.map(({ step, records }) =>
    [step.table, new Map(records.map((record, index) => [record.Id, step.keepsIds ? record.Id : `${step.object}-${index + 1}`]))]))
  const missing: string[] = []
  const converted = captured.map(({ step, records }): LocalTable => {
    const own = localIds.get(step.table)!
    const days = step.anchorDate === undefined ? 0 : daysBetween(today(), step.anchorDate)
    const rows = records.map((record): LocalRow => ({
      [step.key]: own.get(record.Id),
      ...Object.fromEntries(step.fields.map(({ field, column, type }) =>
        [column, days && isDate(type) && !isEmpty(record[field]) ? addDays(String(record[field]), days) : record[field]])),
      // Salesforce makes the name of a person account from its first and last name.
      ...record.IsPersonAccount === true && step.nameColumn && { [step.nameColumn]: '' },
      ...step.recordType !== undefined && { record_type: step.recordType },
      ...Object.fromEntries(step.lookups.map(({ field, column, tables }) => [column, isEmpty(record[field]) ? ''
        : tables.map(table => localIds.get(table)?.get(record[field])).find(Boolean)
          ?? (step.keepsIds ? record[field] : void missing.push(`${step.name}: ${field} of ${record.Id}`))])),
    }))
    const columns = [step.key, ...step.fields.map(field => field.column), ...step.lookups.map(lookup => lookup.column), ...step.recordType === undefined ? [] : ['record_type']]
    return { name: step.table, key: step.key, columns, rows }
  })
  if (missing.length) {
    throw new NimbaError('INCOMPLETE_DATASET', `${missing.length} lookup(s) point to records that the mapping does not capture. Capture those records too, or filter these out with soql_filter.\n${missing.slice(0, 10).join('\n')}`)
  }
  return converted
}
