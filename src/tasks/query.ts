import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { writeCsv } from '../packages/csv.js'
import type { Row } from '../salesforce/org.js'
import { OrgTask } from './task.js'

export class Query extends OrgTask<{ query: string; tooling?: boolean; result_file?: string }> {
  static override description = 'Run a SOQL query and return its records.'
  static override optionsSchema: OptionSpecs = {
    query: { type: 'string', required: true, description: 'The SOQL query.' },
    tooling: { type: 'boolean', default: false, description: 'Query the Tooling API.' },
    result_file: { type: 'string', description: 'A CSV file to write the records to. A field of a related record gets a column such as Account.Name.' },
  }
  static override outputs = { records: { type: 'array' as const, description: 'Every record the query matched.' } }

  async execute(): Promise<TaskResult> {
    const { query, tooling, result_file: file } = this.options
    const records = await this.org.query(query, { tooling })
    if (file) {
      await writeFile(resolve(this.ctx.projectDir, file), csvOf(query, records))
      this.logger.info(`Wrote ${records.length} record(s) to ${file}.`)
    }
    return { success: true, data: { records } }
  }
}

/** The records as CSV, with the columns in the order of the query. */
function csvOf(query: string, records: readonly Row[]): string {
  const cellsOf = records.map(record => cells(record))
  const rows = cellsOf.map(found => new Map(found.map(({ name, value }) => [name.toLowerCase(), value])))
  const listed = /^\s*SELECT\s+([\w.,\s]+?)\s+FROM\s/i.exec(query)?.[1]?.split(',').map(field => field.trim())
  // A query with functions or subqueries does not say what Salesforce calls its columns.
  const columns = listed?.every(field => /^[\w.]+$/.test(field)) ? listed : [...new Set(cellsOf.flat().map(({ name }) => name))]
  return writeCsv([columns, ...rows.map(row => columns.map(column => row.get(column.toLowerCase()) ?? ''))])
}

/** Each value of a record, by the path to it. The records of a subquery are one value, as JSON. */
function cells(record: Row, path = ''): { name: string; value: string }[] {
  return Object.entries(record).filter(([field]) => field !== 'attributes').flatMap(([field, value]) => {
    const name = path + field
    if (value === null || value === undefined) return { name, value: '' }
    if (typeof value !== 'object') return { name, value: String(value) }
    return 'records' in value ? { name, value: JSON.stringify(value.records) } : cells(value as Row, `${name}.`)
  })
}
