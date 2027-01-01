import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { idColumn, type Mapping, type MappingStep } from './mapping.js'
import { orgSchema, type MatchRules, type OrgField } from './org-schema.js'

export type CaptureStep = {
  name: string
  object: string
  table: string
  soql: string
  /** The column that identifies a row. */
  key: string
  /** Whether the dataset keeps the Salesforce IDs, because the mapping has a column for them. */
  keepsIds: boolean
  fields: { field: string; column: string; type: string }[]
  /** A lookup may point outside the dataset when the org lacks one of its objects, and the dataset does not keep Salesforce IDs. */
  lookups: { field: string; column: string; tables: readonly string[]; mayPointOutside: boolean }[]
  anchorDate?: string
  recordType?: string
  recordTypes: boolean
  /** Whether the object can be a person account. */
  persons: boolean
  /** The column with an account's name. */
  nameColumn?: string
}

/** Match a mapping to the org. It reports every name that the org lacks. */
export async function planCapture(org: Org, mapping: Mapping, { namespace, drop }: MatchRules = {}): Promise<CaptureStep[]> {
  const { findObject, fieldFinder } = await orgSchema(org, namespace)
  const captured = drop ? mapping.filter(([, step]) => findObject(step.sf_object)) : mapping
  const tables = captured.map(([, step]) => step.table)
  const problems = [...new Set(tables.filter((table, index) => tables.indexOf(table) !== index))]
    .map(table => `More than one step uses the table ${table}. Give each step a table of its own to capture it.`)
  const steps: CaptureStep[] = []
  for (const [name, step] of mapping) {
    const object = findObject(step.sf_object)
    const missing = `${name}: the org has no object ${step.sf_object}.`
    if (object) steps.push({ name, ...planStep(object, step, await fieldFinder(object), tables, text => problems.push(`${name}: ${text}`), drop && (text => drop(`${name}: ${text}`))) })
    else if (drop) drop(`${missing} The step is left out.`)
    else problems.push(missing)
  }
  if (problems.length) throw new NimbaError('INVALID_MAPPING', problems.join('\n'))
  return steps
}

function planStep(
  object: string, step: MappingStep, find: (name: string) => OrgField | undefined, tables: readonly string[], problem: (text: string) => void, drop?: (text: string) => void,
): Omit<CaptureStep, 'name'> {
  const { table } = step
  const orgField = (wanted: string) => {
    const field = find(wanted)
    const missing = `${object}.${wanted} does not exist for this user.`
    if (!field) drop ? drop(`${missing} The field is left out.`) : problem(missing)
    return field
  }
  const fields = Object.entries(step.fields).filter(([field]) => field.toLowerCase() !== 'id').flatMap(([wanted, column]) => {
    const field = orgField(wanted)
    return field ? [{ field: field.name, column, type: field.type }] : []
  })
  const persons = ['Account', 'Contact'].includes(object) && find('IsPersonAccount') !== undefined
  if (persons && !fields.some(({ field }) => field === 'IsPersonAccount')) fields.push({ field: 'IsPersonAccount', column: 'IsPersonAccount', type: 'boolean' })
  const lookups = Object.entries(step.lookups).flatMap(([wanted, lookup]) => {
    const missing = lookup.table.filter(target => !tables.includes(target))
    if (drop && missing.length === lookup.table.length) {
      drop(`nothing captures ${missing.join(', ')}. The lookup ${wanted} is left out.`)
      return []
    }
    if (!drop && missing.length) problem(`${wanted} refers to ${missing.join(', ')}, which the mapping does not capture.`)
    const field = orgField(wanted)
    return field ? [{ field: field.name, column: lookup.key_field ?? wanted, tables: lookup.table.filter(target => !missing.includes(target)), mayPointOutside: missing.length > 0 && idColumn(step) === undefined }] : []
  })
  const key = idColumn(step) ?? 'id'
  const columns = [key, ...fields.map(({ column }) => column), ...lookups.map(({ column }) => column)].map(column => column.toLowerCase())
  if (new Set(columns).size < columns.length) problem(`two fields use the same column of ${table}.`)
  return {
    object, table, key, keepsIds: idColumn(step) !== undefined, fields, lookups, persons,
    soql: select(object, [...fields, ...lookups].map(({ field }) => field), step),
    recordTypes: fields.some(({ field }) => field === 'RecordTypeId'),
    nameColumn: object === 'Account' ? fields.find(({ field }) => field === 'Name')?.column : undefined,
    ...step.anchor_date !== undefined && { anchorDate: step.anchor_date }, ...step.record_type !== undefined && { recordType: step.record_type },
  }
}

function select(object: string, fields: readonly string[], { soql_filter, record_type }: MappingStep): string {
  const filter = soql_filter?.trim().replace(/^WHERE\s+/i, '')
  const conditions = [...record_type ? [`RecordType.DeveloperName = ${quote(record_type)}`] : [], ...filter ? [`(${filter})`] : []]
  return `SELECT ${[...new Set(['Id', ...fields])].join(', ')} FROM ${object}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`
}
