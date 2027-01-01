import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import yaml from 'js-yaml'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { exists } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import type { Row } from '../salesforce/org.js'
import { incomplete, isComplete, report } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = { handlers?: List; namespace?: string | null; active?: boolean; restore?: boolean; restore_file?: string | boolean }
type Handler = { id: string; object: string; class: string; active: boolean }

/** Whether each handler was active, by org ID and then by Object:Class. One file can serve several orgs. */
const Saved = z.record(z.string(), z.record(z.string(), z.boolean()))
const nameOf = (handler: Handler) => `${handler.object}:${handler.class}`

const remembersNothing = (file: unknown) => /^false$/i.test(String(file))

export class SetTDTMHandlerStatus extends OrgTask<Options> {
  static override description = 'Turn NPSP or EDA trigger handlers on or off, and remember how they were so that restore can put them back.'
  static override optionsSchema: OptionSpecs = {
    handlers: listOption('The handlers to change, by class, by object or as Object:Class. Defaults to all of them.'),
    namespace: { type: ['string', 'null'], description: 'The namespace of Trigger_Handler__c, such as npsp. An org that has the object without it works too.' },
    active: { type: 'boolean', default: false, description: 'Turn the handlers on.' },
    restore: { type: 'boolean', default: false, description: 'Put back what the restore file remembers for this org, and forget it.' },
    restore_file: { type: ['string', 'boolean'], description: 'A file in the project that remembers the handlers. False remembers nothing. Defaults to a file in ~/.nimba/trigger-handlers.' },
  }
  static override outputs = { changed: { type: 'array' as const, description: 'The handlers that changed, as Object:Class.' } }

  /** The files of a release never change, so an install remembers the handlers beside them. */
  static installable: Installable = {
    files: noFiles, repeatable: true,
    pin: async ({ restore_file: file, ...options }) => ({ ...options, ...remembersNothing(file) && { restore_file: false } }),
  }

  async execute(): Promise<TaskResult> {
    const { active = false, restore = false } = this.options
    const file = this.restoreFile()
    if (restore && !file) throw new NimbaError('INVALID_OPTIONS', 'Restoring needs a restore file.')
    const saved = file && await exists(file) ? this.parse(file, await readFile(file, 'utf8')) : {}
    const { orgId } = this.org.identity
    const { object, prefix } = await this.handlerObject()
    const handlers = await this.handlers(object, prefix)
    if (restore) {
      const before = saved[orgId]
      if (!before) throw new NimbaError('NOTHING_TO_RESTORE', `${file} remembers no trigger handlers for this org.`)
      const gone = Object.keys(before).filter(name => !handlers.some(handler => nameOf(handler) === name))
      if (gone.length) this.logger.warn(`These handlers no longer exist: ${gone.join(', ')}.`)
      const changed = await this.update(object, prefix, handlers, handler => before[nameOf(handler)] ?? handler.active)
      delete saved[orgId]
      await this.save(file!, saved)
      return { success: true, data: { changed } }
    }
    const wanted = this.chosen(handlers)
    if (file) {
      // Saved before the org changes, so a failure can be restored. What an earlier run saved is older, so it stays.
      const now = wanted.filter(handler => handler.active !== active).map(handler => [nameOf(handler), handler.active] as const)
      if (now.length) await this.save(file, { ...saved, [orgId]: { ...Object.fromEntries(now), ...saved[orgId] } })
    }
    return { success: true, data: { changed: await this.update(object, prefix, wanted, () => active) } }
  }

  private restoreFile(): string | undefined {
    const { restore_file: file } = this.options
    if (remembersNothing(file)) return undefined
    if (typeof file === 'string') return resolve(this.ctx.projectDir, file)
    return join(this.ctx.stateDir ?? join(homedir(), '.nimba'), 'trigger-handlers', `${this.org.identity.orgId}.yml`)
  }

  private parse(file: string, text: string): z.infer<typeof Saved> {
    const parsed = Saved.safeParse(yaml.load(text) ?? {})
    if (!parsed.success) throw new NimbaError('INVALID_RESTORE_FILE', `${file} is not a restore file that Nimba wrote.`)
    return parsed.data
  }

  private async save(file: string, saved: z.infer<typeof Saved>) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, yaml.dump(saved))
  }

  private async handlerObject(): Promise<{ object: string; prefix: string }> {
    const { namespace } = this.options
    const names = new Set((await this.org.connection.describeGlobal()).sobjects.map(({ name }) => name))
    const prefix = [...namespace ? [`${namespace}__`] : [], ''].find(prefix => names.has(`${prefix}Trigger_Handler__c`))
    if (prefix === undefined) throw new NimbaError('OBJECT_NOT_FOUND', 'The org has no Trigger_Handler__c object. Set namespace to the namespace of its package.')
    return { object: `${prefix}Trigger_Handler__c`, prefix }
  }

  private async handlers(object: string, prefix: string): Promise<Handler[]> {
    const rows = await this.org.query<Row>(`SELECT Id, ${prefix}Class__c, ${prefix}Object__c, ${prefix}Active__c FROM ${object}`)
    return rows.map(row => ({
      id: String(row.Id), class: String(row[`${prefix}Class__c`]), object: String(row[`${prefix}Object__c`]), active: row[`${prefix}Active__c`] === true,
    }))
  }

  private chosen(handlers: Handler[]): Handler[] {
    const names = toList(this.options.handlers)
    const matches = (handler: Handler, name: string) => [handler.class, handler.object, nameOf(handler)].includes(name)
    const unknown = names.filter(name => !handlers.some(handler => matches(handler, name)))
    // CumulusCI passes over these, and NPSP's own install plan names some.
    if (unknown.length) this.logger.warn(`The org has no trigger handler for ${unknown.join(', ')}.`)
    return names.length ? handlers.filter(handler => names.some(name => matches(handler, name))) : handlers
  }

  private async update(object: string, prefix: string, handlers: Handler[], wanted: (handler: Handler) => boolean): Promise<string[]> {
    const changes = handlers.filter(handler => wanted(handler) !== handler.active)
    const records = changes.map(handler => ({ Id: handler.id, [`${prefix}Active__c`]: wanted(handler) }))
    const write = report({ object, operation: 'update' }, await writeRecords(this.org, { object, operation: 'update', records }, this.ctx.signal))
    if (!isComplete([write])) throw incomplete([write], this.logger)
    const names = changes.map(nameOf)
    this.logger.info(names.length ? `Changed ${names.join(', ')}.` : 'Every handler already has this status.')
    return names
  }
}
