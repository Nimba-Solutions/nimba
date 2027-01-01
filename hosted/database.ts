import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'

export type Database = pg.Pool
/** A pool, or one client inside a transaction. */
export type Queryable = Pick<pg.ClientBase, 'query'>

export function openDatabase(connectionString: string): Database {
  const pool = new pg.Pool({ connectionString })
  // An idle connection can drop. The pool opens another, and the next query reports a real outage.
  pool.on('error', error => console.error(`Lost a database connection: ${error.message}`))
  return pool
}

/** The versions of the tables, oldest first. Version 1 creates them. */
export async function readSchema(): Promise<string[]> {
  const text = await readFile(join(import.meta.dirname, 'schema.sql'), 'utf8')
  return text.split(/^-- version \d+$/m).slice(1)
}

/** Create the tables, or bring them up to date. Returns how many versions it applied. */
export function migrate(database: Database, schema: string[]): Promise<number> {
  return transaction(database, async client => {
    // Two deployments can start at once. The second waits here, and then has nothing to do.
    await client.query("select pg_advisory_xact_lock(hashtext('nimba-publisher migrate'))")
    await client.query('create table if not exists schema_versions (version integer primary key, at timestamptz not null default now())')
    const current = await currentVersion(client)
    for (const [index, statements] of schema.entries()) {
      if (index < current) continue
      await client.query(statements)
      await client.query('insert into schema_versions (version) values ($1)', [index + 1])
    }
    return Math.max(0, schema.length - current)
  })
}

const currentVersion = async (db: Queryable) =>
  (await db.query<{ version: number }>('select coalesce(max(version), 0) as version from schema_versions')).rows[0]!.version

/** Refuse to start on tables that this version of the program does not know. */
export async function checkSchema(database: Database): Promise<void> {
  const [current, { length }] = [await currentVersion(database).catch(() => 0), await readSchema()]
  if (current !== length) throw new Error(`The database has version ${current} of the tables, and this program needs version ${length}. ${current < length ? 'Run nimba-publisher migrate.' : 'Install a newer nimba-publisher.'}`)
}

export async function transaction<T>(database: Database, work: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await database.connect()
  try {
    await client.query('begin')
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
