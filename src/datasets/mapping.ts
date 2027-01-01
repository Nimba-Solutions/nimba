import { loadRawYaml } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { toList } from '../options.js'
import { readOr } from './dataset.js'

const text = z.string().min(1)
const oneOf = <const T extends string>(...values: T[]) => z.string().transform(value => value.toLowerCase()).pipe(z.enum(values))

const LookupSchema = z.strictObject({
  table: z.union([text.transform(table => [table]), z.array(text).min(1)]),
  key_field: text.optional(),
  after: text.optional(),
})
const StepSchema = z.strictObject({
  sf_object: text,
  table: text.optional(),
  fields: z.union([z.array(text).transform(names => Object.fromEntries(names.map(name => [name, name]))), z.record(text, text)]).nullish(),
  lookups: z.record(text, LookupSchema).nullish(),
  static: z.record(text, z.union([z.string(), z.number(), z.boolean()])).nullish(),
  filters: z.array(text).nullish(),
  soql_filter: text.optional(),
  api: oneOf('rest', 'bulk', 'smart').optional(),
  batch_size: z.int().positive().max(10_000).optional(),
  bulk_mode: oneOf('serial', 'parallel').optional(),
  record_type: text.optional(),
  /** The day that the dates in the dataset are relative to. YAML reads a plain date as a Date. */
  anchor_date: z.union([z.iso.date(), z.date().transform(date => date.toISOString().slice(0, 10))]).optional(),
  /** `upsert` lets Salesforce find the record by its key, `etl_upsert` lets Nimba, and `smart_upsert` picks one. */
  action: oneOf('insert', 'upsert', 'etl_upsert', 'smart_upsert').default('insert'),
  update_key: z.union([z.string(), z.array(z.string())]).transform(toList).default([]),
}).superRefine(({ action, update_key: keys, fields }, context) => {
  const problem = (message: string) => context.addIssue({ code: 'custom', path: ['update_key'], message })
  if (action === 'insert' && keys.length) problem('Only an upsert has an update_key.')
  if (action !== 'insert' && !keys.length) problem('An upsert needs an update_key.')
  if (action === 'upsert' && keys.length > 1) problem('Use etl_upsert for more than one field.')
  const mapped = Object.keys(fields ?? {}).map(field => field.toLowerCase())
  for (const key of keys) if (!mapped.includes(key.toLowerCase())) problem(`${key} is not one of the fields.`)
}).transform(step => ({
  ...step, table: step.table ?? step.sf_object,
  fields: step.fields ?? {}, lookups: step.lookups ?? {}, static: step.static ?? {}, filters: step.filters ?? [],
}))
export type MappingStep = z.infer<typeof StepSchema>
export type Mapping = [name: string, step: MappingStep][]

export const readMapping = (path: string): Mapping => toMapping(readOr(path, () => loadRawYaml(path)), path)

/** Check what a mapping file holds. `path` names the file in an error. */
export function toMapping(content: unknown, path: string): Mapping {
  const { success, data, error } = z.record(z.string(), StepSchema).safeParse(content)
  if (!success) throw new NimbaError('INVALID_MAPPING', `Nimba cannot use ${path}. ${z.prettifyError(error)}`)
  return Object.entries(data)
}

/** The dataset column that holds the record's Salesforce ID, when the mapping gives it one. */
export const idColumn = ({ fields }: MappingStep): string | undefined =>
  Object.entries(fields).find(([field]) => field.toLowerCase() === 'id')?.[1]
