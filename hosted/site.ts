import type { Queryable } from './database.js'

/** What the site says about itself. */
export type SiteProfile = {
  name: string
  company: string | null
  welcome: string | null
  copyright: string | null
  logo: string | null
  favicon: string | null
  scratch_org_agreement: string | null
}

const unnamed: SiteProfile = { name: 'Nimba Publisher', company: null, welcome: null, copyright: null, logo: null, favicon: null, scratch_org_agreement: null }

/** The site's profile. Without a database there is still a page to show, which says that something is wrong. */
export async function readSite(db: Queryable): Promise<SiteProfile> {
  const { rows: [site] } = await db.query<SiteProfile>('select name, company, welcome, copyright, logo, favicon, scratch_org_agreement from site')
    .catch(() => ({ rows: [] }))
  return site ?? unnamed
}

export async function readImage(db: Queryable, hash: string): Promise<{ type: string; bytes: Buffer } | undefined> {
  const { rows: [image] } = await db.query<{ type: string; bytes: Buffer }>('select type, bytes from images where hash = $1', [hash])
  return image
}
