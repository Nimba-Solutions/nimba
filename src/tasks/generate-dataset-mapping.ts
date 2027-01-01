import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import yaml from 'js-yaml'
import { loadOrder, type Reference } from '../datasets/load-order.js'
import { namespaceOption, type Namespace } from '../datasets/org-names.js'
import type { OrgField } from '../datasets/org-schema.js'
import { NimbaError } from '../errors.js'
import { listOption, toList, type List } from '../options.js'
import { quote } from '../salesforce/soql.js'
import { OrgTask } from './task.js'

type Options = { path?: string; namespace_prefix?: Namespace; include?: List; ignore?: List; strip_namespace?: boolean; break_cycles?: 'ask' | 'auto' }
/** The fields to load of one object, by name. */
type Schema = Map<string, Map<string, OrgField>>
type Step = { sf_object: string; fields?: string[]; lookups?: Record<string, { table: string | string[]; after?: string }> }

/** Objects that hold no data of their own, or that Salesforce does not let anyone load. */
const unloadable = ['User', 'Group', 'LookedUpFromActivity', 'OpenActivity', 'Task', 'Event', 'ActivityHistory']
const isCustom = (name: string) => name.endsWith('__c')

export class GenerateDatasetMapping extends OrgTask<Options> {
  static override description = 'Write a mapping file for extract_dataset and load_dataset, from the custom objects and fields of the org.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', default: 'datasets/mapping.yml', description: 'The mapping file to write. It replaces the one that is there.' },
    namespace_prefix: { ...namespaceOption, description: 'The namespace of the project. Its objects and fields are mapped as well as those with no namespace.' },
    include: listOption('Objects to map even if they have no custom fields.'),
    ignore: listOption('Objects to leave out, and fields to leave out, as Object.Field.'),
    strip_namespace: { type: 'boolean', default: true, description: 'Write names without the namespace, so the mapping also works in an org without the package.' },
    break_cycles: { type: 'string', enum: ['ask', 'auto'], default: 'ask', description: 'What to do when objects need each other. ask stops and names them, and auto loads the first one first.' },
  }
  static override outputs = { objects: { type: 'array' as const, description: 'The objects in the mapping, in the order they load.' } }

  async execute(): Promise<TaskResult> {
    const { path = 'datasets/mapping.yml', break_cycles } = this.options
    const schema = await this.schema()
    const references = [...schema].flatMap(([object, fields]) => [...fields.values()].filter(isLookup).flatMap(field =>
      field.referenceTo!.filter(target => target !== object).map((target): Reference => ({ object, target, field: field.name, required: !field.nillable }))))
    const order = loadOrder([...schema.keys()], references, break_cycles === 'auto')
    const file = resolve(this.ctx.projectDir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, yaml.dump(this.mapping(schema, order), { lineWidth: -1, noRefs: true }))
    this.logger.info(`Mapped ${order.length} object(s) in ${path}.`)
    return { success: true, data: { objects: order } }
  }

  private get namespace() { return this.options.namespace_prefix?.replace(/__$/, '') }

  /** The name without the project's namespace. */
  private withoutNamespace(name: string) {
    const prefix = this.namespace && `${this.namespace}__`
    return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name
  }

  /** Whether the project owns a custom object, by its name. */
  private isOurs(name: string) {
    return isCustom(name) && this.withoutNamespace(name).split('__').length === 2
  }

  /** The project's objects, the objects with a field of the project, and the parents that those need. */
  private async schema(): Promise<Schema> {
    const { connection } = this.org
    const { sobjects } = await connection.describeGlobal()
    const [include, ignore] = [toList(this.options.include), toList(this.options.ignore)]
    const loadable = new Set(sobjects.filter(({ name, customSetting, createable }) =>
      createable && !customSetting && !ignore.includes(name) && !unloadable.includes(name) && !/(ChangeEvent|__mdt|__e)$/.test(name)).map(({ name }) => name))
    const unknown = include.filter(name => !sobjects.some(object => object.name === name))
    if (unknown.length) throw new NimbaError('OBJECT_NOT_FOUND', `The org has no object named ${unknown.join(', ')}.`)

    const extended = await this.org.query<{ EntityDefinition: { QualifiedApiName: string } | null }>(
      `SELECT EntityDefinition.QualifiedApiName FROM CustomField WHERE NamespacePrefix = null${this.namespace ? ` OR NamespacePrefix = ${quote(this.namespace)}` : ''}`, { tooling: true })
    const objects = new Set([...include, ...[...loadable].filter(name => this.isOurs(name)),
      ...extended.flatMap(({ EntityDefinition: object }) => object && loadable.has(object.QualifiedApiName) ? [object.QualifiedApiName] : [])])

    const described = new Map<string, Awaited<ReturnType<typeof connection.describe>>>()
    // A set visits what is added to it during the loop.
    for (const name of objects) {
      const object = await connection.describe(name)
      described.set(name, object)
      for (const { type, name: field, referenceTo } of object.fields) {
        if (type === 'reference' && isCustom(field)) for (const target of referenceTo ?? []) if (loadable.has(target)) objects.add(target)
      }
    }
    return new Map([...described].map(([name, { fields, recordTypeInfos }]) => [name, new Map(fields.filter(field =>
      // Every object has the record type Master.
      field.name === 'RecordTypeId' ? recordTypeInfos.length > 1 : isWanted(field) && !ignore.includes(`${name}.${field.name}`)
        && (field.type !== 'reference' || field.referenceTo?.length && field.referenceTo.every(target => objects.has(target)))).map(field => [field.name, field]))]))
  }

  private mapping(schema: Schema, order: readonly string[]): Record<string, Step> {
    const short = (name: string, others: { has(name: string): boolean }) => {
      const stripped = this.withoutNamespace(name)
      return this.options.strip_namespace === false || others.has(stripped) ? name : stripped
    }
    const objectName = (name: string) => short(name, schema)
    return Object.fromEntries(order.map((object, index): [string, Step] => {
      const all = schema.get(object)!
      const sorted = [...all.values()].sort((a, b) => a.name < b.name ? -1 : 1)
      const fields = sorted.filter(field => !isLookup(field)).map(field => short(field.name, all))
      const lookups = sorted.filter(isLookup).map(field => {
        const last = Math.max(...field.referenceTo!.map(target => order.indexOf(target)))
        const tables = field.referenceTo!.map(objectName)
        return [short(field.name, all), { table: tables.length === 1 ? tables[0]! : tables, ...last >= index && { after: `Insert ${objectName(order[last]!)}` } }] as const
      })
      return [`Insert ${objectName(object)}`, {
        sf_object: objectName(object), ...fields.length && { fields }, ...lookups.length && { lookups: Object.fromEntries(lookups) },
      }]
    }))
  }
}

const isLookup = ({ type, name }: OrgField) => type === 'reference' && name !== 'RecordTypeId'

/** Custom fields, names, fields that a record cannot do without, and lookups. The caller checks where a lookup points. */
const isWanted = ({ name, type, label, createable, nillable }: OrgField) => createable && type !== 'base64' && !label.includes('(Deprecated)')
  && (isCustom(name) || ['Name', 'FirstName', 'LastName'].includes(name) || !nillable || type === 'reference')
