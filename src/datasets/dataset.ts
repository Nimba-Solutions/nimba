import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { NimbaError } from '../errors.js'

export type LocalRow = Record<string, unknown>
export type LocalTable = { name: string; key: string; columns: string[]; rows: LocalRow[] }

export const isEmpty = (value: unknown) => value === null || value === undefined || value === ''
/** Datasets hold a checkbox as text. */
export const isTrue = (value: unknown) => /^(true|1)$/i.test(String(value))
export const isSalesforceId = (value: unknown) => /^([a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(String(value))

/** The tables of a dataset. */
export class Dataset {
  private constructor(private readonly database: DatabaseSync) {}

  /** Run a SQL script in memory. */
  static read(path: string): Dataset {
    const script = readOr(path, () => readFileSync(path, 'utf8'))
    return new Dataset(run(open(':memory:'), script, path))
  }

  /** Open a database file, without changing it. */
  static open(path: string): Dataset {
    if (!existsSync(path)) throw new NimbaError('FILE_NOT_READ', `There is no database at ${path}.`)
    return new Dataset(run(open(path, true), 'SELECT * FROM sqlite_master', path))
  }

  /** The name of the first of these columns that the table has, in any case. */
  column(table: string, ...names: string[]): string | undefined {
    const columns = this.columns(table).map(({ name }) => name)
    return names.flatMap(name => columns.find(column => column.toLowerCase() === name.toLowerCase()) ?? [])[0]
  }

  /** The column that identifies a row. */
  key(table: string): string {
    const key = this.columns(table).find(({ pk }) => pk)?.name
    if (!key) throw new NimbaError('INVALID_DATASET', `The dataset has no table ${table}, or the table has no primary key.`)
    return key
  }

  /** Rows that pass every SQL condition. Rows with the same `order` stay together, so parallel batches lock fewer parents. */
  rows(table: string, conditions: readonly string[] = [], order: readonly string[] = []): LocalRow[] {
    const where = conditions.length ? ` WHERE ${conditions.map(condition => `(${condition})`).join(' AND ')}` : ''
    return this.database.prepare(`SELECT * FROM ${name(table)}${where} ORDER BY ${[...order, this.key(table)].map(name).join(', ')}`).all()
  }

  close() { this.database.close() }

  private columns(table: string): { name: string; pk: boolean }[] {
    return this.database.prepare('SELECT name, pk FROM pragma_table_info(?)').all(table).map(row => ({ name: String(row.name), pk: Number(row.pk) > 0 }))
  }
}

/** What a load calls a row of a dataset, in its reports and in the table of IDs. */
export const rowName = (table: string, key: unknown) => `${table}/${key}`

/** Where a database file keeps the Salesforce ID of each row that a load wrote, for a later load of the same file. */
const idTable = 'nimba_ids'

export function readIds(path: string): Map<string, string> {
  if (!existsSync(path)) return new Map()
  const database = open(path, true)
  try {
    if (!database.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(idTable)) return new Map()
    return new Map(database.prepare(`SELECT row, sf_id FROM ${idTable}`).all().map(({ row, sf_id }) => [String(row), String(sf_id)]))
  } finally {
    database.close()
  }
}

/** Replace the IDs that a database file keeps. */
export function saveIds(path: string, ids: ReadonlyMap<string, string>): void {
  const database = run(open(path), `BEGIN; DROP TABLE IF EXISTS ${idTable}; CREATE TABLE ${idTable} (row TEXT PRIMARY KEY, sf_id TEXT NOT NULL);`, path)
  try {
    const insert = database.prepare(`INSERT INTO ${idTable} VALUES (?, ?)`)
    for (const [row, id] of ids) insert.run(row, id)
    database.exec('COMMIT')
  } finally {
    database.close()
  }
}

/** The tables with records that a database file has. */
export function recordTables(path: string): string[] {
  if (!existsSync(path)) return []
  const database = open(path, true)
  try {
    return database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> ? AND name NOT LIKE 'sqlite_%'").all(idTable).map(row => String(row.name))
  } finally {
    database.close()
  }
}

/** Delete the records of a database file, and keep the IDs of the ones that were loaded. */
export function dropRecordTables(path: string): void {
  const tables = recordTables(path)
  if (tables.length) run(open(path), `BEGIN; ${tables.map(table => `DROP TABLE ${name(table)};`).join(' ')} COMMIT;`, path).close()
}

/** The file that a database URL names. Nimba has a driver for SQLite only. */
export function sqliteFile(url: string, projectDir: string): string {
  const path = /^sqlite:\/\/\/(.+)$/.exec(url)?.[1]
  if (!path) throw new NimbaError('NOT_SUPPORTED', 'Nimba supports only SQLite databases. Write database_url as sqlite:///path/to/file.db.')
  return resolve(projectDir, path)
}

/** The SQL script that `Dataset.read` turns back into these tables. */
export function datasetScript(tables: readonly LocalTable[]): string {
  const statements = tables.flatMap(({ name: table, key, columns, rows }) => [
    `CREATE TABLE ${name(table)} (\n${columns.map(column => `\t${name(column)} VARCHAR(255)${column === key ? ' NOT NULL' : ''}, \n`).join('')}\tPRIMARY KEY (${name(key)})\n);`,
    ...rows.map(row => `INSERT INTO ${name(table)} VALUES(${columns.map(column => sqlText(String(row[column] ?? ''))).join(',')});`),
  ])
  return ['BEGIN TRANSACTION;', ...statements, 'COMMIT;', ''].join('\n')
}

/** Add the tables of a script to a database file. A table that is already there stops it before anything changes. */
export function runInFile(path: string, script: string): void {
  run(open(path), script, path).close()
}

function open(path: string, readOnly = false): DatabaseSync {
  // Node prints a warning when this module loads, so it loads only for a dataset.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  return new DatabaseSync(path, { readOnly })
}

function run(database: DatabaseSync, script: string, path: string): DatabaseSync {
  try {
    database.exec(script)
    return database
  } catch (error) {
    database.close()
    throw new NimbaError('INVALID_DATASET', `SQLite cannot use ${path}:${(error as Error).message}.`, { cause: error })
  }
}

const name = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`
export const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`

export function readOr<T>(path: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new NimbaError('FILE_NOT_READ', `Nimba cannot read ${path}: ${(error as Error).message}`, { cause: error })
  }
}
