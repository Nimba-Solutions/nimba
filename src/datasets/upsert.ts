import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { isEmpty, isSalesforceId, isTrue, type LocalRow } from './dataset.js'

export type KeyField = { field: string; column: string; type: string }
/** An upsert that Salesforce matches by one field, or one that Nimba matches by any fields. */
export type Upsert = { externalId: string } | { keys: KeyField[] }

/** The ID of the org's record that has the same key as each row. A row with an empty key matches none. */
export async function findMatches(org: Org, object: string, keys: readonly KeyField[], rows: readonly LocalRow[]): Promise<(string | undefined)[]> {
  const [first] = keys
  if (keys.length === 1 && first?.field === 'Id') return rows.map(row => isSalesforceId(row[first.column]) ? String(row[first.column]) : undefined)
  const records = await org.query<{ Id: string; [field: string]: unknown }>(`SELECT Id, ${keys.map(({ field }) => field).join(', ')} FROM ${object}`)
  const ids = new Map<string, string[]>()
  for (const record of records) {
    const key = keyOf(keys, ({ field }) => record[field])
    if (key) ids.set(key, [...ids.get(key) ?? [], record.Id])
  }
  return rows.map(row => {
    const key = keyOf(keys, ({ column }) => row[column])
    const [id, ...others] = (key && ids.get(key)) || []
    if (others.length) throw new NimbaError('AMBIGUOUS_KEY', `${others.length + 1} ${object} records have the key ${key}: ${[id, ...others].join(', ')}. Choose an update_key that identifies one.`)
    return id
  })
}

function keyOf(keys: readonly KeyField[], valueOf: (key: KeyField) => unknown): string | undefined {
  const values = keys.map(valueOf)
  return values.some(isEmpty) ? undefined : JSON.stringify(values.map((value, index) => comparable(keys[index]!.type, value)))
}

/** A dataset holds text, and Salesforce changes how it writes some of it. */
function comparable(type: string, value: unknown): string {
  if (type === 'boolean') return String(isTrue(value))
  if (['int', 'double', 'currency', 'percent'].includes(type)) return String(Number(value))
  return type === 'email' ? String(value).toLowerCase() : String(value)
}
