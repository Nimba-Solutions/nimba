import type { Queryable } from './database.js'

type Limit = { most: number; within: string }
/** What one visitor may do, and in what time. */
const limits = {
  'sign-in': { most: 20, within: '10 minutes' },
  check: { most: 20, within: '10 minutes' },
  'scratch-org': { most: 3, within: '1 day' },
  'admin-api': { most: 600, within: '10 minutes' },
  'wrong-token': { most: 20, within: '10 minutes' },
} satisfies Record<string, Limit>
export type Limited = keyof typeof limits

/** Count one attempt. False, and not counted, when the visitor has made too many. */
export async function countAttempt(db: Queryable, kind: Limited, visitor: string): Promise<boolean> {
  const { most, within } = limits[kind]
  const { rowCount } = await db.query(`
    insert into attempts (kind, visitor) select $1, $2
    where (select count(*) from attempts where kind = $1 and visitor = $2 and at > now() - $3::interval) < $4`, [kind, visitor, within, most])
  return rowCount === 1
}

/** Forget attempts that no limit counts any more. */
export const forgetAttempts = (db: Queryable) => db.query("delete from attempts where at <= now() - case kind when 'scratch-org' then interval '1 day' else interval '10 minutes' end")

/** What an address counts as. An IPv6 visitor can use all of a /64 network, so the network counts. */
export async function networkOf(db: Queryable, address: string): Promise<string> {
  const { rows: [row] } = await db.query<{ network: string }>(
    'select network(set_masklen($1::inet, case family($1::inet) when 4 then 32 else 64 end))::text as network', [address])
  return row!.network
}
