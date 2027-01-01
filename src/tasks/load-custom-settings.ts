import { resolve } from 'node:path'
import { loadRawYaml, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { readOr } from '../datasets/dataset.js'
import { NimbaError } from '../errors.js'
import { incomplete, isComplete, report, type RecordWrite, type WriteReport } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { quote } from '../salesforce/soql.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

const Values = z.record(z.string(), z.unknown())
const User = z.union([z.strictObject({ name: z.string() }), z.strictObject({ email: z.string() })])
const Location = z.union([z.literal('org'), z.strictObject({ profile: z.string() }), z.strictObject({ user: User })])
/** A list setting has named records. A hierarchy setting has one for each location. */
const Settings = z.record(z.string().regex(/^\w+$/), z.union([z.array(z.strictObject({ location: Location, data: Values })), z.record(z.string(), Values.nullable())]))

export class LoadCustomSettings extends OrgTask<{ settings_path: string }> {
  static override description = 'Load the records of custom settings from a YAML file.'
  static override optionsSchema: OptionSpecs = {
    settings_path: { type: 'string', required: true, description: 'The YAML file. It maps each custom setting to its records by name, or to a list of records that each have a location and data.' },
  }
  static override outputs = { writes: { type: 'array' as const, description: 'For each write, the IDs of the records and what went wrong.' } }
  static installable: Installable = { files: async ({ settings_path }) => [String(settings_path)], repeatable: true }

  async execute(): Promise<TaskResult> {
    const path = resolve(this.ctx.projectDir, this.options.settings_path)
    const { success, data, error } = Settings.safeParse(readOr(path, () => loadRawYaml(path)))
    if (!success) throw new NimbaError('INVALID_SETTINGS', `Nimba cannot use ${path}. ${z.prettifyError(error)}`)
    // Everything that can be wrong with the file is found before the first write.
    const planned: RecordWrite[] = []
    for (const [object, records] of Object.entries(data)) planned.push(...Array.isArray(records) ? await this.hierarchy(object, records) : [this.list(object, records)])

    const writes: WriteReport[] = []
    for (const write of planned) {
      if (!write.records.length) continue
      const result = report(write, await writeRecords(this.org, write, this.ctx.signal))
      writes.push(result)
      if (!isComplete([result])) return { success: false, data: { writes }, error: incomplete(writes, this.logger) }
      this.logger.info(`Loaded ${result.written.length} ${write.object} record(s).`)
    }
    return { success: true, data: { writes } }
  }

  private list(object: string, records: Record<string, z.infer<typeof Values> | null>): RecordWrite {
    return { operation: 'upsert', externalId: 'Name', object, records: Object.entries(records).map(([name, values]) => ({ ...values, Name: name })) }
  }

  private async hierarchy(object: string, entries: { location: z.infer<typeof Location>; data: z.infer<typeof Values> }[]): Promise<RecordWrite[]> {
    const existing = await this.org.query<{ Id: string; SetupOwnerId: string }>(`SELECT Id, SetupOwnerId FROM ${object}`)
    const records = await Promise.all(entries.map(async ({ location, data }) => ({ ...data, SetupOwnerId: await this.owner(object, location) })))
    const idOf = (owner: string) => existing.find(({ SetupOwnerId }) => SetupOwnerId === owner)?.Id
    return [
      // Salesforce does not let a record change its owner, so an update leaves it out.
      { operation: 'update', object, records: records.flatMap(({ SetupOwnerId, ...values }) => idOf(SetupOwnerId) ? [{ ...values, Id: idOf(SetupOwnerId) }] : []) },
      { operation: 'insert', object, records: records.filter(({ SetupOwnerId }) => !idOf(SetupOwnerId)) },
    ]
  }

  private async owner(object: string, location: z.infer<typeof Location>): Promise<string> {
    if (location === 'org') return this.org.identity.orgId
    const from = 'profile' in location ? `Profile WHERE Name = ${quote(location.profile)}`
      : `User WHERE ${'name' in location.user ? `Username = ${quote(location.user.name)}` : `Email = ${quote(location.user.email)}`}`
    const owners = await this.org.query<{ Id: string }>(`SELECT Id FROM ${from} LIMIT 2`)
    if (owners.length !== 1) throw new NimbaError('OWNER_NOT_FOUND', `${object}: ${owners.length ? 'more than one record matches' : 'no record matches'} ${from}. There must be exactly one.`)
    return owners[0]!.Id
  }
}
