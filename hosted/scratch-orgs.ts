import { randomUUID } from 'node:crypto'
import { NimbaError } from '../src/errors.js'
import { makesOrgs } from './catalog.js'
import { transaction, type Database, type Queryable } from './database.js'
import { random, sha256 } from './sessions.js'

/** The texts a visitor accepts before this site makes an org: the site's, and the product's. */
export const scratchOrgTerms = (site: string | null, product: string | null) => [site, product].filter(Boolean).join('\n\n')

/**
 * Ask the worker for an org to try a release in. The browser that keeps `token` is signed in to it once it
 * exists. Undefined when the plan offers none. `terms` is what the visitor accepted. With `installs`, the
 * install starts on its own once the checks have passed.
 */
export async function requestScratchOrg(db: Queryable, digest: string, email: string, terms: string, installs: boolean): Promise<{ token: string } | undefined> {
  if (await orgsLeft(db) < 1) throw new NimbaError('NO_SCRATCH_ORGS', 'This site has created as many orgs as it can in one day.')
  const token = random()
  const { rowCount } = await db.query(`
    with org as (
      insert into scratch_orgs (id, release_digest, purpose, email, agreement, installs)
      select $1, digest, 'visit', $3, nullif($4, ''), $5 from releases r join plans l on l.product = r.product and l.slug = r.plan join products p on p.slug = r.product
      where digest = $2 and ${makesOrgs} returning id)
    insert into sessions (token_hash, verifier, login, return_to, scratch_org, expires_at, ends_at)
    select $6, '', 'sandbox', '/releases/' || $2, id, now() + interval '3 hours', now() + interval '30 days' from org`,
  [randomUUID(), digest, email, terms, installs, sha256(token)])
  return rowCount ? { token } : undefined
}

/** How many more orgs the operator's daily limit allows. Tests count too, because they use up the same daily limit of the Dev Hub. */
const orgsLeft = async (db: Queryable) => (await db.query<{ left: number }>(
  `select greatest(0, (select scratch_orgs_a_day from site) - count(*))::int as "left" from scratch_orgs where requested_at > now() - interval '1 day'`)).rows[0]!.left

/** Ask the worker to install the main plan of the latest version of each product in a new org of its own. Returns an ID for each. */
export function requestReleaseTests(database: Database, product?: string): Promise<string[]> {
  return transaction(database, async db => {
    const left = await orgsLeft(db)
    const { rows } = await db.query<{ id: string }>(`
      insert into scratch_orgs (id, release_digest, purpose, agreement, installs)
      select gen_random_uuid(), digest, 'test', agreement, true
      from releases r join plans l on l.product = r.product and l.slug = r.plan join products p on p.slug = r.product
      where version = latest_version(r.product) and tier = 'primary' and tested and scratch_definition is not null and p.slug = coalesce($1, p.slug)
      returning id`, [product])
    if (rows.length > left) throw new NimbaError('NO_SCRATCH_ORGS', `Orgs needed for the tests: ${rows.length}. Orgs left under the daily limit: ${left}. Test one product, raise scratch_orgs_a_day, or try again later.`)
    return rows.map(row => row.id)
  })
}

export type TestResult = { product: string; version: string; status: string; message: string | null }

/** How a test ended, or undefined while it runs. The worker then deletes its org. */
export async function readTest(db: Queryable, id: string): Promise<TestResult | undefined> {
  const { rows: [test] } = await db.query<TestResult>(`
    select product, version, coalesce(i.status, s.status) as status, coalesce(i.message, s.message) as message
    from scratch_orgs s join releases on digest = release_digest left join installs i on i.id = install_id
    where s.id = $1 and s.status in ('deleting', 'deleted', 'failed')`, [id])
  return test
}
