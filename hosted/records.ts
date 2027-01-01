import { createHash } from 'node:crypto'
import { DatabaseError } from 'pg'
import { z } from 'zod'
import { NimbaError } from '../src/errors.js'
import { transaction, type Database, type Queryable } from './database.js'

/**
 * Everything an operator reads or changes, by a path such as `products/volunteer-app`. The commands and
 * the admin API both work on these, so a new column needs only a field here.
 */
type Kind = {
  /** The columns that a path names, in order. */
  key: string[]
  /** A query for every record. */
  read: string
  order: string
  /** What can be set. A kind without fields is read-only. */
  fields?: z.ZodObject
  /** Whether setting a path that has no record makes one. */
  creates?: boolean
  removes?: boolean
  /** Where the links with an earlier slug are kept, and the column that names the record there. */
  oldSlugs?: { table: string; column: string }
}

type Picture = { type: string; bytes: Buffer }

/** Clears the field when the text is empty. */
const orNothing = <T extends z.ZodType>(schema: T) => z.preprocess(value => value === '' ? null : value, schema.nullable())
const text = z.string().min(1)
const words = orNothing(text)
const yes = z.union([z.boolean(), z.stringbool()])
const whole = z.coerce.number().int()
const slugRule = 'A name for links holds letters, digits, _ and -, such as volunteer-app.'
const slug = z.string().regex(/^[\w-]+$/, slugRule)
const orgKinds = z.preprocess(value => typeof value === 'string' ? value.split(',').map(kind => kind.trim()).filter(Boolean) : value,
  z.array(z.enum(['production', 'sandbox', 'scratch'])))
/** A data URL. SVG is refused, because it can hold scripts. */
const picture = orNothing(z.string().max(1_500_000, 'The picture is larger than 1 MB.')
  .regex(/^data:image\/(png|jpeg|gif|webp|x-icon);base64,[A-Za-z0-9+/=]+$/, 'A picture is a PNG, JPEG, GIF, WebP or ICO file.')
  .transform((url): Picture => ({ type: url.slice(5, url.indexOf(';')), bytes: Buffer.from(url.slice(url.indexOf(',') + 1), 'base64') })))
const definition = orNothing(z.preprocess((value, context) => {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    context.addIssue('This is not JSON.')
    return z.NEVER
  }
}, z.record(z.string(), z.json())))

const kinds: Record<string, Kind> = {
  site: {
    key: [], read: 'select name, company, welcome, copyright, logo, favicon, sign_in_package, scratch_org_agreement, scratch_orgs_a_day, longest_queue, log_days from site', order: 'name',
    fields: z.strictObject({
      name: text, company: words, welcome: words, copyright: words, logo: picture, favicon: picture,
      sign_in_package: words, scratch_org_agreement: words, scratch_orgs_a_day: whole, longest_queue: whole, log_days: whole,
    }),
  },
  categories: {
    key: ['slug'], read: 'select * from categories', order: 'position, title', creates: true, removes: true,
    fields: z.strictObject({ slug, title: text, description: words, position: whole, listed: yes }),
  },
  products: {
    key: ['slug'], read: 'select * from products', order: 'slug', creates: true, removes: true, oldSlugs: { table: 'old_product_slugs', column: 'product' },
    fields: z.strictObject({
      slug, title: text, summary: words, description: text, category: words, position: whole, listed: yes, visible_to: words,
      icon: picture, color: orNothing(z.string().toLowerCase()), image: picture, agreement: words, error_message: words,
    }),
  },
  plans: {
    key: ['product', 'slug'], read: 'select * from plans', order: 'product, position, slug', creates: true, removes: true,
    oldSlugs: { table: 'old_plan_slugs', column: 'plan' },
    fields: z.strictObject({
      slug, title: text, tier: z.enum(['primary', 'secondary', 'additional']), position: whole, listed: yes, visible_to: words, org_kinds: orgKinds,
      preflight_message: words, post_install_message: words, error_message: words,
      scratch_definition: definition, scratch_days: whole, tested: yes,
    }),
  },
  versions: {
    key: ['product', 'version'], read: 'select * from versions', order: 'product, added_at desc',
    fields: z.strictObject({ description: words, beta: yes, listed: yes }),
  },
  releases: { key: ['digest'], read: 'select digest, product, version, plan, directory, added_at from releases', order: 'added_at desc' },
  allowlists: {
    key: ['slug'], read: 'select * from allowlists', order: 'slug', creates: true, removes: true,
    fields: z.strictObject({ slug, instructions: words, org_kinds: orgKinds }),
  },
  'allowed-orgs': {
    key: ['allowlist', 'org_id'], read: 'select * from allowed_orgs', order: 'allowlist, org_id', creates: true, removes: true,
    fields: z.strictObject({ note: words }),
  },
  installs: {
    key: ['id'], order: 'created_at desc',
    read: `select id, product, version, plan, org_id, status, message, agreement, warnings, created_at, started_at, finished_at
      from installs join releases on digest = release_digest`,
  },
  checks: {
    key: ['id'], order: 'created_at desc',
    read: `select p.id, product, version, plan, org_id, case when checked_at is null then 'waiting' when findings @> '[{"action":"error"}]' then 'failed' else 'passed' end as status,
      findings, requested_at as created_at, checked_at from preflights p join releases on digest = release_digest join org_connections c on c.id = connection_id`,
  },
  'scratch-orgs': {
    key: ['id'], order: 'created_at desc',
    read: `select s.id, product, version, plan, purpose, org_id, status, message, install_id, requested_at as created_at, expires_at
      from scratch_orgs s join releases on digest = release_digest`,
  },
  tokens: { key: ['name'], read: 'select name, created_at, expires_at from api_tokens', order: 'name', removes: true },
}
export const kindNames = Object.keys(kinds)

const tables: Record<string, string> = { 'allowed-orgs': 'allowed_orgs', tokens: 'api_tokens' }
const tableOf = (name: string) => tables[name] ?? name

export type Row = Record<string, unknown>

/** The kind and key that a path names. A path of a kind alone names all its records. */
function parsePath(path: string): { name: string; kind: Kind; key: string[] } {
  const [name = '', ...key] = path.split('/')
  const kind = kinds[name]
  if (!kind || key.length && key.length !== kind.key.length) {
    const shape = kind && [name, ...kind.key.map(column => `<${column}>`)].join('/')
    throw new NimbaError('UNKNOWN_RECORD', shape ? `Name a record as ${shape}.` : `There is no ${name}. Use one of ${kindNames.join(', ')}.`)
  }
  return { name, kind, key }
}

const matching = (columns: string[], from = 1) => columns.map((column, index) => `${column} = $${index + from}`).join(' and ') || 'true'

/** The records of a kind, or the one that a path names. `since` and `limit` narrow a list, and any column can be compared with a text. */
export async function listRecords(db: Queryable, path: string, { since, limit = '100', ...filters }: Record<string, string> = {}): Promise<Row[]> {
  const { kind, key } = parsePath(path)
  const columns = [...key.length ? kind.key : [], ...Object.keys(filters)]
  const unknown = columns.find(column => !/^[a-z_]+$/.test(column))
  if (unknown !== undefined || !/^\d{1,6}$/.test(limit)) throw new NimbaError('UNKNOWN_FILTER', `Nothing can be compared with ${unknown ?? `limit ${limit}`}.`)
  const values = [...key, ...Object.values(filters)]
  const conditions = columns.map((column, index) => `${column}::text = $${index + 1}`)
  if (since !== undefined) conditions.push(`created_at >= $${values.push(since)}::timestamptz`)
  const { rows } = await db.query<Row>(
    `select * from (${kind.read}) records where ${conditions.join(' and ') || 'true'} order by ${kind.order} limit ${limit}`, values).catch(readable)
  return rows
}

export async function readRecord(db: Queryable, path: string): Promise<Row> {
  const [row] = await listRecords(db, path)
  if (!row) throw notFound(path)
  return row
}
const notFound = (path: string) => new NimbaError('RECORD_NOT_FOUND', `There is no ${path}.`)

/** Change some fields of a record, or make it. Links with an earlier slug keep working. */
export async function setRecord(db: Database, path: string, input: Row): Promise<Row> {
  const { name, kind, key } = parsePath(path)
  if (!kind.fields || key.length !== kind.key.length) throw new NimbaError('READ_ONLY', `${path} cannot be set.`)
  const parsed = kind.fields.partial().safeParse(input)
  if (!parsed.success) throw new NimbaError('INVALID_FIELDS', z.prettifyError(parsed.error))
  const given = Object.entries(parsed.data)
  // A record such as an allowed org can say everything in its path.
  if (!given.length && !kind.creates) throw new NimbaError('INVALID_FIELDS', `Set at least one of ${Object.keys(kind.fields.shape).join(', ')}.`)
  const newKey = kind.key.map((column, index) => column === 'slug' ? String(parsed.data.slug ?? key[index]) : key[index]!)
  if (kind.key.includes('slug') && !slug.safeParse(newKey.at(-1)).success) throw new NimbaError('INVALID_FIELDS', slugRule)

  await transaction(db, async client => {
    const values: unknown[] = []
    for (const [, value] of given) values.push(isPicture(value) ? await savePicture(client, value) : value)
    const columns = given.map(([column]) => column)
    if (kind.oldSlugs) await claimSlug(client, kind.oldSlugs, key, newKey)
    const changes = columns.map((column, index) => `${column} = $${index + key.length + 1}`).join(', ')
    const { rowCount } = await client.query(changes ? `update ${tableOf(name)} set ${changes} where ${matching(kind.key)}`
      : `select from ${tableOf(name)} where ${matching(kind.key)}`, [...key, ...values])
    if (rowCount) {
      if (kind.oldSlugs && newKey.at(-1) !== key.at(-1)) await keepOldSlug(client, kind.oldSlugs, key, newKey)
      return
    }
    if (!kind.creates || 'slug' in parsed.data) throw notFound(path)
    const all = [...kind.key, ...columns]
    await client.query(`insert into ${tableOf(name)} (${all.join(', ')}) values (${all.map((_, index) => `$${index + 1}`).join(', ')})`, [...key, ...values])
  }).catch(readable)
  return readRecord(db, [name, ...newKey].join('/'))
}

const isPicture = (value: unknown): value is Picture => typeof value === 'object' && value !== null && 'bytes' in value && value.bytes instanceof Buffer

async function savePicture(db: Queryable, { type, bytes }: Picture): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex')
  await db.query('insert into images (hash, type, bytes) values ($1, $2, $3) on conflict do nothing', [hash, type, bytes])
  return hash
}

/** Refuse a slug that links to another record. A record can have its own earlier slug back. */
async function claimSlug(db: Queryable, { table, column }: { table: string; column: string }, key: string[], newKey: string[]) {
  const within = newKey.length > 1 ? ' and product = $3' : ''
  const rest = newKey.slice(0, -1)
  await db.query(`delete from ${table} where slug = $1 and ${column} = $2${within}`, [newKey.at(-1), key.at(-1), ...rest])
  const { rowCount } = await db.query(`select from ${table} where slug = $1${rest.length ? ' and product = $2' : ''}`, [newKey.at(-1), ...rest])
  if (rowCount) throw new NimbaError('SLUG_TAKEN', `Earlier links with ${newKey.at(-1)} lead to something else. Choose another name.`)
}

async function keepOldSlug(db: Queryable, { table, column }: { table: string; column: string }, key: string[], newKey: string[]) {
  const columns = [...key.length > 1 ? ['product'] : [], 'slug', column]
  await db.query(`insert into ${table} (${columns.join(', ')}) values (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, [...key, newKey.at(-1)])
}

export async function removeRecord(db: Queryable, path: string): Promise<void> {
  const { name, kind, key } = parsePath(path)
  if (!kind.removes || !key.length) throw new NimbaError('READ_ONLY', `${path} cannot be removed.`)
  const { rowCount } = await db.query(`delete from ${tableOf(name)} where ${matching(kind.key)}`, key).catch(readable)
  if (!rowCount) throw notFound(path)
}

const broken: Record<string, string> = {
  one_plan_of_a_tier: 'The product already has a plan of this tier. Change the tier of that one first.',
}

/** Say what the database refused in words for an operator. */
export function readable(error: unknown): never {
  if (!(error instanceof DatabaseError)) throw error
  const { code, column, constraint = '', detail, message } = error
  if (code === '23502') throw new NimbaError('INVALID_FIELDS', `Set ${column}.`)
  if (broken[constraint]) throw new NimbaError('INVALID_FIELDS', broken[constraint])
  // Class 22 is a value of the wrong form, 23 a broken rule, and 42703 an unknown column.
  if (/^(22|23)|^42703$/.test(code ?? '')) throw new NimbaError('INVALID_FIELDS', detail ?? message)
  throw error
}
