import { NimbaError } from '../src/errors.js'
import { isNamed, openRelease, type Release } from '../src/publisher/release.js'
import type { UiOptions } from '../src/publisher/steps.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { transaction, type Database, type Queryable } from './database.js'
import { readable } from './records.js'

/** The connection of a visitor who is signed in. Restricted products and plans show only to the orgs on their list. */
export type Viewer = { id: string; org_id: string; org_kind: OrgKind } | undefined
const asValues = (viewer: Viewer) => [viewer?.org_id ?? null, viewer?.org_kind ?? null]

export type Look = { title: string; icon: string | null; color: string | null }
export type ProductSummary = Look & { slug: string; summary: string | null }
export type Category = { title: string | null; description: string | null; products: ProductSummary[] }

/** Every product that this visitor can find without a link. Products without a category come last. */
export async function readCatalog(db: Queryable, viewer: Viewer): Promise<Category[]> {
  const { rows } = await db.query<Category>(`
    select c.title, c.description, json_agg(json_build_object('slug', p.slug, 'title', p.title, 'summary', p.summary, 'icon', p.icon, 'color', p.color)
      order by p.position, p.title) as products
    from products p left join categories c on c.slug = p.category
    where p.listed and c.listed is not false and latest_version(p.slug) is not null and may_see(p.visible_to, $1, $2)
    group by c.slug order by c.slug is null, c.position, c.title`, asValues(viewer))
  return rows
}

export type OfferedVersion = { version: string; beta: boolean; listed: boolean; description: string | null }
export type OfferedPlan = { digest: string; title: string; tier: 'primary' | 'secondary' | 'additional' }
export type Product = Look & {
  slug: string; description: string; image: string | null
  /** False when the visitor's org is not on the product's list. `instructions` then say what to do. */
  allowed: boolean; instructions: string | null
  latest: string | null
  /** From the one added last. */
  versions: OfferedVersion[]
}

export async function findProduct(db: Queryable, slug: string, viewer: Viewer): Promise<Product | undefined> {
  const { rows: [product] } = await db.query<Product>(`
    select p.slug, p.title, p.description, p.icon, p.color, p.image, may_see(p.visible_to, $2, $3) as allowed,
      (select instructions from allowlists a where a.slug = p.visible_to) as instructions, latest_version(p.slug) as latest,
      (select coalesce(json_agg(json_build_object('version', version, 'beta', beta, 'listed', listed, 'description', v.description) order by added_at desc), '[]')
        from versions v where product = p.slug and exists (select from releases r where r.product = v.product and r.version = v.version)) as versions
    from products p where p.slug = $1`, [slug, ...asValues(viewer)])
  return product
}

/** The slug that replaced an earlier one. */
export async function currentSlug(db: Queryable, slug: string): Promise<string | undefined> {
  const { rows: [row] } = await db.query<{ product: string }>('select product from old_product_slugs where slug = $1', [slug])
  return row?.product
}

/** The ways to install a version, the main one first. */
export async function listPlans(db: Queryable, product: string, version: string, viewer: Viewer): Promise<OfferedPlan[]> {
  const { rows } = await db.query<OfferedPlan>(`
    select digest, title, tier from releases r join plans l on l.product = r.product and l.slug = r.plan
    where r.product = $1 and version = $2 and listed and may_see(visible_to, $3, $4)
    order by ${byTier}`, [product, version, ...asValues(viewer)])
  return rows
}
const byTier = "array_position('{primary,secondary,additional}', tier), position, title"

/** The release behind a link to a version, or to `latest`. Without a plan it is the main one. */
export async function findDigest(db: Queryable, product: string, version: string, plan?: string): Promise<string | undefined> {
  const { rows: [release] } = await db.query<{ digest: string }>(`
    select digest from releases r join plans l on l.product = r.product and l.slug = r.plan
    where r.product = $1 and version = case $2 when 'latest' then latest_version($1) else $2 end
      and case when $3::text is null then listed else l.slug in ($3, (select o.plan from old_plan_slugs o where o.product = $1 and o.slug = $3)) end
    order by ${byTier} limit 1`, [product, version, plan ?? null])
  return release?.digest
}

/** A step as customers see it. */
export type OfferedStep = UiOptions & { path: string }
export type OfferedRelease = Look & {
  digest: string; product: string; version: string; beta: boolean; plan_title: string; steps: OfferedStep[]
  /** The version that replaced this one. */
  newer: string | null
  allowed: boolean; instructions: string | null
  /** The kinds of org that customers can install it in. Empty when it installs only in orgs that this site makes. */
  org_kinds: OrgKind[]
  /** Whether it installs in the org the visitor is signed in to. */
  suits: boolean
  preflight_message: string | null; post_install_message: string | null; error_message: string | null; agreement: string | null
  /** For how many days an org that this site makes to try the release would last, if it makes one. */
  scratch_days: number | null
  /** How long an install usually takes, once enough have finished. */
  usual_seconds: number | null
}

/** As in MetaDeploy: the median of the last 20 installs, if there are 5. */
const usualSeconds = `(
  select case when count(*) >= 5 then percentile_cont(0.5) within group (order by seconds) end from (
    select extract(epoch from finished_at - started_at)::float8 as seconds from installs
    where release_digest = digest and status = 'done' order by finished_at desc limit 20) latest)`

/** An SQL condition: visitors can have an org made to try this release. Nobody makes one for a restricted plan, because it would be on no list. */
export const makesOrgs = `'devhub' = any (org_providers) and scratch_definition is not null and l.visible_to is null and p.visible_to is null
  and exists (select from org_connections where dev_hub)`

export async function findRelease(db: Queryable, digest: string, viewer: Viewer): Promise<OfferedRelease | undefined> {
  const { rows: [release] } = await db.query<OfferedRelease>(`
    select digest, r.product, p.title, p.icon, p.color, r.version, v.beta, l.title as plan_title, r.steps,
      case when 'user' = any (org_providers) then l.org_kinds else '{}' end as org_kinds, may_install(digest, $4) as suits,
      case when v.added_at < (select added_at from versions n where n.product = r.product and n.version = latest_version(r.product))
        then latest_version(r.product) end as newer,
      may_see(p.visible_to, $2, $3) and may_see(l.visible_to, $2, $3) as allowed,
      (select instructions from allowlists a where a.slug = case when may_see(p.visible_to, $2, $3) then l.visible_to else p.visible_to end) as instructions,
      nullif(concat_ws(E'\\n\\n', l.preflight_message, messages->>'preflight_message'), '') as preflight_message,
      nullif(concat_ws(E'\\n\\n', l.post_install_message, messages->>'post_install_message'), '') as post_install_message,
      coalesce(messages->>'error_message', l.error_message, p.error_message) as error_message, p.agreement,
      case when ${makesOrgs} then l.scratch_days end as scratch_days, ${usualSeconds} as usual_seconds
    from releases r join products p on p.slug = r.product join plans l on l.product = r.product and l.slug = r.plan
      join versions v on v.product = r.product and v.version = r.version
    where digest = $1`, [digest, ...asValues(viewer), viewer?.id ?? null])
  return release
}

/**
 * Offer a published release as one plan of a version. The folder must stay where it is. The release can
 * say which plan it is. Its title and tier then replace the ones the plan had, and the rest of the plan
 * belongs to the operator.
 */
export async function addRelease(db: Database, product: string, folder: string,
  { plan: named, beta = false, listed = true }: { plan?: string; beta?: boolean; listed?: boolean } = {}): Promise<Release> {
  const release = await openRelease(folder)
  const { digest, version, directory, plan: carried } = release
  const plan = named ?? carried?.slug ?? 'install'
  const { title, tier, is_listed, allowed_org_providers: providers = ['user', 'devhub'], slug: _, ...messages } = carried ?? {}
  const steps = JSON.stringify(offeredSteps(release))
  if (version === 'latest') throw new NimbaError('RELEASE_VERSION', 'A version cannot be called latest, because the links to the latest version use that name.')
  await transaction(db, async client => {
    const exists = async (sql: string, ...values: string[]) => (await client.query(sql, values)).rowCount === 1
    if (!await exists('select from products where slug = $1', product)) {
      throw new NimbaError('PRODUCT_NOT_FOUND', `There is no product ${product}. Add it with nimba-publisher set products/${product}.`)
    }
    // Most products have one plan, so nobody has to describe that one.
    if (carried || plan === 'install') {
      await client.query(`insert into plans as old (product, slug, title, tier, listed) values ($1, $2, $3, $4, $5)
        on conflict (product, slug) do update set title = coalesce($6, old.title), tier = coalesce($7, old.tier)`,
      [product, plan, title ?? 'Install', tier ?? 'primary', is_listed ?? true, title, tier])
    } else if (!await exists('select from plans where product = $1 and slug = $2', product, plan)) {
      throw new NimbaError('PLAN_NOT_FOUND', `${product} has no plan ${plan}. Add it with nimba-publisher set plans/${product}/${plan}.`)
    }
    await client.query('insert into versions (product, version, beta, listed) values ($1, $2, $3, $4) on conflict do nothing', [product, version, beta, listed])
    const { rowCount } = await client.query(`insert into releases (digest, product, plan, version, directory, steps, messages, org_providers)
      values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`, [digest, product, plan, version, directory, steps, messages, providers])
    if (!rowCount) throw new NimbaError('RELEASE_OFFERED', `${product} already has the plan ${plan} in version ${version}, or this release was added before.`)
  }).catch(readable)
  return release
}

const offeredSteps = (release: Release): OfferedStep[] => release.steps.map(step => {
  const { path, name, ui_options } = step
  if (!ui_options || !isNamed(step)) throw new NimbaError('STEP_NAME_MISSING', `Step ${path} (${name}) has no name for customers. Add ui_options to the step in nimba.yml, and publish again.`)
  return { path, ...ui_options }
})
