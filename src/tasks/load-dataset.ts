import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { Dataset, isEmpty, isSalesforceId, isTrue, readIds, rowName, saveIds, sqliteFile, type LocalRow } from '../datasets/dataset.js'
import { datasetFile } from '../datasets/files.js'
import { planLoad, type LoadStep, type Lookup } from '../datasets/load-plan.js'
import { LoadRollback, rollbackSummary } from '../datasets/load-rollback.js'
import { readMapping } from '../datasets/mapping.js'
import { namespaceFor, namespaceOptions, type NamespaceOptions } from '../datasets/org-names.js'
import { markRecentlyViewed } from '../datasets/recently-viewed.js'
import { addDays, isDate } from '../datasets/relative-dates.js'
import { findMatches } from '../datasets/upsert.js'
import { NimbaError } from '../errors.js'
import { exists } from '../metadata/source.js'
import type { Row } from '../salesforce/org.js'
import { incomplete, isAnswered, isComplete, logFailures, report, type WriteOperation, type WriteReport } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { quoteAll } from '../salesforce/soql.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

/** How to load records, wherever they come from. Every task that loads a dataset has these options. */
export type LoadOptions = NamespaceOptions & {
  bulk_mode?: 'Serial' | 'Parallel'; drop_missing_schema?: boolean; ignore_row_errors?: boolean; enable_rollback?: boolean; set_recently_viewed?: boolean
}
export const loadOptions: OptionSpecs = {
  bulk_mode: { type: 'string', enum: ['Serial', 'Parallel'], default: 'Parallel', description: 'How the Bulk API runs batches, for steps that do not say.' },
  drop_missing_schema: { type: 'boolean', default: false, description: 'Leave out the objects and fields that the org lacks, and log each one. Otherwise, one that is missing stops the load before it writes.' },
  ignore_row_errors: { type: 'boolean', default: false, description: 'Go on when Salesforce refuses a record, and log each one with the reason. A record with no answer still stops the load.' },
  enable_rollback: { type: 'boolean', default: false, description: 'When the load fails, delete the records it made, and give the records it changed their earlier values.' },
  set_recently_viewed: { type: 'boolean', default: true, description: 'Show the newest 1,000 records of each loaded object as recently viewed.' },
  ...namespaceOptions,
}

type Options = LoadOptions & { mapping?: string; sql_path?: string; database_url?: string; start_step?: string; reset_oids?: boolean; org_shape_match_only?: boolean }
/** A record to write, and the row it comes from. */
type Entry = { row: string; record: Row }
/** A row that was loaded without a lookup, because Salesforce refused the row it points to. */
type EmptyLookup = { row: string; field: string; refused: string }

const defaults = { mapping: 'datasets/mapping.yml', sql_path: 'datasets/sample.sql' }

export class LoadDataset extends OrgTask<Options> {
  static override description = 'Load the records of a dataset into the org.'
  static override optionsSchema: OptionSpecs = {
    mapping: { type: 'string', description: `The file that maps tables to objects. Defaults to ${defaults.mapping}. Without this option, sql_path and database_url, the dataset named after the org comes first, and a project without either has nothing to load.` },
    sql_path: { type: 'string', description: `The SQL script with the records. Defaults to ${defaults.sql_path}.` },
    database_url: { type: 'string', description: 'A SQLite database with the records, as sqlite:///path/to/file.db. It replaces sql_path.' },
    start_step: { type: 'string', description: 'The step of the mapping to start at. The steps before it are skipped.' },
    reset_oids: { type: 'boolean', default: true, description: 'Forget which records earlier loads made from database_url. Set it to false on each load, and the file keeps their IDs, so that a later load can point to them.' },
    org_shape_match_only: { type: 'boolean', default: false, description: 'Load only the dataset named after the org, whatever the other options say. The load_sample_data task does more.' },
    ...loadOptions,
  }
  static override outputs = {
    writes: { type: 'array' as const, description: 'For each write, the IDs of the records and what went wrong.' },
    empty_lookups: { type: 'array' as const, description: 'The rows that were loaded without a lookup, because Salesforce refused the row it points to.' },
    rollback: { type: 'array' as const, description: 'For each write that undid a failed load, the IDs of the records and what went wrong.' },
  }

  static installable: Installable = {
    repeatable: false,
    files: async ({ mapping, sql_path, database_url, org_shape_match_only }) => {
      if (database_url) throw new NimbaError('NOT_PUBLISHABLE', 'A release holds a dataset as SQL, so use sql_path instead of database_url.')
      if (org_shape_match_only) throw new NimbaError('NOT_PUBLISHABLE', 'The org of a customer has no dataset named after it, so set mapping and sql_path instead of org_shape_match_only.')
      return [String(mapping ?? defaults.mapping), String(sql_path ?? defaults.sql_path)]
    },
  }

  /** The Salesforce ID of each loaded row. */
  private ids = new Map<string, string>()
  private readonly writes: WriteReport[] = []
  private readonly emptyLookups: EmptyLookup[] = []
  /** The database that keeps the IDs for a later load. */
  private idFile?: string
  private rollback?: LoadRollback

  async execute(): Promise<TaskResult> {
    const { projectDir } = this.ctx
    const { start_step: startStep, reset_oids = true, drop_missing_schema, ignore_row_errors, enable_rollback, set_recently_viewed = true } = this.options
    const found = await this.files()
    if (!found) {
      this.logger.info('The project has no dataset for this org, so nothing was loaded.')
      return { success: true, data: { writes: [] } }
    }
    const steps = readMapping(resolve(projectDir, found.mapping))
    const database = found.database_url && sqliteFile(found.database_url, projectDir)
    if (enable_rollback) {
      this.rollback = new LoadRollback(this.org, this.ctx.signal)
      if (ignore_row_errors) this.logger.warn('With ignore_row_errors, a record that Salesforce refuses does not start the rollback.')
    }
    const earlier = database ? readIds(database) : new Map<string, string>()
    if (database && !reset_oids) [this.ids, this.idFile] = [earlier, database]
    else if (database && earlier.size) saveIds(database, new Map())
    const dataset = database ? Dataset.open(database) : Dataset.read(resolve(projectDir, found.sql_path))
    try {
      const drop = drop_missing_schema ? (text: string) => this.logger.warn(text) : undefined
      const plan = await planLoad(this.org, dataset, steps, { namespace: namespaceFor(this.options), drop, startStep, ids: this.ids })
      await this.loadAll(plan, dataset)
      if (this.mustStop) throw incomplete(this.writes, this.logger)
      this.logEmptyLookups()
      if (set_recently_viewed) await markRecentlyViewed(this.org, [...new Set(plan.map(({ object }) => object))], this.logger)
      return { success: true, data: this.data }
    } catch (error) {
      if (!this.writes.length) throw error
      return await this.failed(error instanceof Error ? error : new Error(String(error)))
    } finally {
      dataset.close()
    }
  }

  /** The dataset to load: the one the options name, or the one named after the org, or the project's only one. */
  private async files(): Promise<{ mapping: string; sql_path: string; database_url?: string } | undefined> {
    const { mapping, sql_path, database_url, org_shape_match_only: only } = this.options
    if (!only && (mapping || sql_path || database_url)) return { mapping: mapping || defaults.mapping, sql_path: sql_path || defaults.sql_path, database_url }
    const { orgName, projectDir } = this.ctx
    const named = orgName ? [{ mapping: datasetFile(orgName, 'mapping.yml'), sql_path: datasetFile(orgName, 'dataset.sql') }] : []
    for (const files of [...named, ...only ? [] : [defaults]]) {
      if (await exists(resolve(projectDir, files.mapping)) && await exists(resolve(projectDir, files.sql_path))) return files
    }
    return undefined
  }

  private get data() {
    return { writes: this.writes, ...this.emptyLookups.length && { empty_lookups: this.emptyLookups } }
  }

  /** Whether a record was refused, or got no answer. Refused ones do not count when the options ignore them. */
  private get mustStop(): boolean {
    return !(this.options.ignore_row_errors ? isAnswered : isComplete)(this.writes)
  }

  private async failed(error: Error): Promise<TaskResult> {
    if (!this.rollback) return { success: false, data: this.data, error }
    this.logger.info('Undoing what the load wrote.')
    const rollback = await this.rollback.undo()
    for (const write of rollback) logFailures(write, this.logger)
    const deleted = new Set(rollback.flatMap(({ operation, written }) => operation === 'delete' ? written : []))
    this.ids = new Map([...this.ids].filter(([, id]) => !deleted.has(id)))
    if (this.idFile) saveIds(this.idFile, this.ids)
    error.message += `\n${rollbackSummary(this.writes, rollback)}`
    return { success: false, data: { ...this.data, rollback }, error }
  }

  private logEmptyLookups() {
    for (const [field, lookups] of Map.groupBy(this.emptyLookups, lookup => lookup.field)) {
      this.logger.warn(`${field} is empty in ${lookups.length} row(s), because Salesforce refused the row it points to: ${lookups.map(({ row, refused }) => `${row} to ${refused}`).join(', ')}.`)
    }
  }

  private async loadAll(steps: readonly LoadStep[], dataset: Dataset) {
    for (const [index, step] of steps.entries()) {
      if (step.skipped) {
        this.logger.info(`${step.name}: skipped, because the load starts at a later step.`)
        continue
      }
      await this.load(step, index, dataset)
      for (const earlier of steps.slice(0, index + 1)) {
        if (this.mustStop) return
        await this.link(earlier, earlier.lookups.filter(lookup => lookup.settledAfter === index), dataset)
      }
      if (this.mustStop) return
    }
  }

  private async load(step: LoadStep, index: number, dataset: Dataset) {
    const { object, table, conditions, upsert } = step
    const lookups = step.lookups.filter(lookup => lookup.settledAfter < index)
    const key = dataset.key(table)
    const rows = dataset.rows(table, conditions, lookups.map(lookup => lookup.column))
    const entries = rows.map((source): Entry => {
      const row = rowName(table, source[key])
      return { row, record: { ...this.values(step, source), ...this.references(step, lookups, source, row) } }
    })
    if (!upsert) await this.write(step, { operation: 'insert' }, entries)
    else if ('externalId' in upsert) await this.write(step, { operation: 'upsert', externalId: upsert.externalId }, entries)
    else if (rows.length) {
      const matches = await findMatches(this.org, object, upsert.keys, rows)
      await this.write(step, { operation: 'update' }, entries.flatMap(({ row, record }, at) => matches[at] ? [{ row, record: { Id: matches[at], ...record } }] : []))
      if (!this.mustStop) await this.write(step, { operation: 'insert' }, entries.filter((_, at) => !matches[at]))
    }
    if (!this.mustStop && step.personContacts) await this.findPersonContacts(step, step.personContacts, dataset)
  }

  /** Fill in lookups that point to records loaded after the record itself. A row that was refused, or that only an unknown earlier load had, is left alone. */
  private async link(step: LoadStep, lookups: readonly Lookup[], dataset: Dataset) {
    if (!lookups.length) return
    const key = dataset.key(step.table)
    await this.write(step, { operation: 'update' }, dataset.rows(step.table, step.conditions).flatMap(source => {
      const row = rowName(step.table, source[key])
      const Id = this.ids.get(row)
      const references = Id ? this.references(step, lookups, source, row) : {}
      return Object.keys(references).length ? [{ row, record: { Id, ...references } }] : []
    }))
  }

  private async write(step: LoadStep, operation: WriteOperation, entries: readonly Entry[]) {
    if (!entries.length) return
    const { object, api, batch_size: batchSize, bulk_mode = this.options.bulk_mode } = step
    const write = { ...operation, object, records: entries.map(({ record }) => record), api, batchSize, serial: bulk_mode?.toLowerCase() === 'serial' }
    const remember = await this.rollback?.before(write)
    const outcomes = await writeRecords(this.org, write, this.ctx.signal)
    remember?.(outcomes)
    const result = report(write, outcomes, entries.map(({ row }) => row))
    this.writes.push(result)
    outcomes.forEach((outcome, at) => { if (outcome.state === 'written') this.ids.set(entries[at]!.row, outcome.id) })
    if (this.idFile && result.written.length) saveIds(this.idFile, this.ids)
    if (this.options.ignore_row_errors) logFailures(result, this.logger)
    this.logger.info(`${step.name}: ${write.operation} finished for ${result.written.length} of ${entries.length} ${object} record(s).`)
  }

  /** Learn the IDs of the contacts that Salesforce made with the person accounts. */
  private async findPersonContacts(step: LoadStep, { conditions, account }: NonNullable<LoadStep['personContacts']>, dataset: Dataset) {
    const { table } = step
    const key = dataset.key(table)
    const rows = new Map(dataset.rows(table, conditions).flatMap(source => {
      const row = rowName(table, source[key])
      const { AccountId } = this.references(step, [account], source, row)
      return AccountId || !this.options.ignore_row_errors ? [[AccountId, row] as const] : []
    }))
    const accounts = [...rows.keys()].map(String)
    for (let start = 0; start < accounts.length; start += 200) {
      const contacts = await this.org.query<{ Id: string; AccountId: string }>(
        `SELECT Id, AccountId FROM Contact WHERE IsPersonAccount = true AND AccountId IN (${quoteAll(accounts.slice(start, start + 200))})`)
      for (const { Id, AccountId } of contacts) this.ids.set(rows.get(AccountId)!, Id)
    }
    const missing = [...rows.values()].filter(row => !this.ids.has(row))
    if (missing.length) throw new NimbaError('PERSON_CONTACT_NOT_FOUND', `The org has no person account contact for ${missing.join(', ')}.`)
  }

  /** A record's own values. An empty one is left out, so the org's default applies. */
  private values({ fields, constants, recordType, days }: LoadStep, row: LocalRow): Row {
    const values = fields.filter(({ column }) => !isEmpty(row[column])).map(({ field, column, type }) => {
      const value = row[column]
      return [field, type === 'boolean' ? isTrue(value) : days && isDate(type) ? addDays(String(value), days) : value]
    })
    const type = recordType?.ids.get(String(row[recordType.column]))
    return { ...Object.fromEntries(values), ...constants, ...type && { RecordTypeId: type } }
  }

  /** The IDs that a row's lookups point to. A dataset may also hold the Salesforce ID of a record that is already in the org. */
  private references({ object }: LoadStep, lookups: readonly Lookup[], source: LocalRow, row: string): Row {
    return Object.fromEntries(lookups.filter(({ column }) => !isEmpty(source[column])).flatMap(({ field, column, tables, mayBeEmpty }) => {
      const value = source[column]
      const id = tables.map(table => this.ids.get(rowName(table, value))).find(Boolean) ?? (isSalesforceId(value) ? value : undefined)
      if (id) return [[field, id]]
      if (mayBeEmpty) return []
      if (!this.options.ignore_row_errors) throw new NimbaError('LOOKUP_NOT_LOADED', `${field} refers to ${tables.join(' or ')} ${value}, which was not loaded.`)
      this.emptyLookups.push({ row, field: `${object}.${field}`, refused: tables.map(table => rowName(table, value)).join(' or ') })
      return []
    }))
  }
}
