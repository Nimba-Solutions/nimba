import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { JsonFile } from '../json-file.js'
import { NamedScratchSchema, OrgName, type NamedScratch } from './definitions.js'

/** A scratch org was asked for, and may or may not exist. `tag` finds it in the Dev Hub. */
const Creating = z.strictObject({
  state: z.literal('creating'), hub: z.string(), tag: z.string(), since: z.iso.datetime(), requestId: z.string().optional(),
})
const Created = z.strictObject({
  state: z.literal('created'), hub: z.string(), requestId: z.string(), orgId: z.string(), username: z.string(), expires: z.string(),
})
/** An org that existed already, and only has a name here. The login itself is where the Salesforce CLI keeps its own. */
const Connected = z.strictObject({ state: z.literal('connected'), username: z.string() })
const Records = z.strictObject({
  default: z.string().optional(),
  orgs: z.record(OrgName, z.discriminatedUnion('state', [Creating, Created, Connected])).default({}),
  /** Names given with `nimba org scratch`, beside those in nimba.yml. */
  scratch: z.record(OrgName, NamedScratchSchema).default({}),
})

export type CreatingOrg = z.infer<typeof Creating>
export type CreatedOrg = z.infer<typeof Created>
export type OrgRecord = CreatingOrg | CreatedOrg | z.infer<typeof Connected>

/** The orgs of one project folder, or the ones that every project can use, in one file in the user's Nimba folder. */
export class OrgRecords extends JsonFile<typeof Records> {
  constructor(projectDir: string | undefined) {
    super(join(homedir(), '.nimba', 'orgs', projectDir === undefined ? 'global.json' : fileOf(projectDir)), Records)
  }

  get(name: string): OrgRecord | undefined {
    return this.read().orgs[name]
  }

  set(name: string, record: OrgRecord) {
    return this.update(({ orgs }) => { orgs[name] = record })
  }

  setScratch(name: string, scratch: NamedScratch) {
    return this.update(records => { records.scratch[name] = scratch })
  }

  /** Forget the org, and keep how to create it again. */
  remove(name: string) {
    return this.update(({ orgs }) => { delete orgs[name] })
  }

  /** Forget everything about a name. */
  forget(name: string) {
    return this.update(records => {
      delete records.orgs[name]
      delete records.scratch[name]
      if (records.default === name) delete records.default
    })
  }

  setDefault(name: string | undefined) {
    return this.update(records => { records.default = name })
  }
}

function fileOf(projectDir: string): string {
  const path = realpathSync.native(projectDir)
  return `${basename(path)}-${createHash('sha256').update(path).digest('hex').slice(0, 12)}.json`
}
