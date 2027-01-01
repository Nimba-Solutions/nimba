import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { isEmpty, isSalesforceId, isTrue, rowName, sqlText, type Dataset } from './dataset.js'
import { idColumn, type Mapping, type MappingStep } from './mapping.js'
import { finderIn, isRequired, orgSchema, recordTypesOf, type MatchRules, type OrgField, type RecordType } from './org-schema.js'
import { daysBetween, today } from './relative-dates.js'
import type { KeyField, Upsert } from './upsert.js'

export type Lookup = {
  field: string; column: string; tables: readonly string[]
  /** The index of the step after which every record it can point to exists. */
  settledAfter: number
  /** Whether the org lacks an object that it can point to, so that a row may point to nothing. */
  mayBeEmpty: boolean
}
export type LoadStep = Pick<MappingStep, 'table' | 'api' | 'batch_size' | 'bulk_mode'> & {
  name: string
  /** Whether the load starts at a later step. Its rows have only the IDs that an earlier load gave them. */
  skipped: boolean
  object: string
  /** SQL conditions on the rows of the table. */
  conditions: string[]
  fields: KeyField[]
  lookups: Lookup[]
  /** Values that every record gets. */
  constants: Record<string, unknown>
  /** The column with the source record type, and the target record type for each value in it. */
  recordType?: { column: string; ids: ReadonlyMap<string, string> }
  upsert?: Upsert
  /** How many days later than in the dataset each date is. */
  days: number
  /** The rows for the contacts that Salesforce made with the person accounts, and the lookup to their accounts. */
  personContacts?: { conditions: string[]; account: Lookup }
}

/** A step of a mapping with the objects and fields that the org has for its names. */
type MatchedStep = {
  name: string
  step: MappingStep
  /** The place of the step in the mapping. */
  index: number
  object: string
  find(name: string): OrgField | undefined
  fields: { field: OrgField; source: string }[]
  lookups: { field: OrgField; wanted: string; keyField?: string; tables: readonly string[]; settledAfter: number; mayBeEmpty: boolean }[]
  constants: Record<string, unknown>
  /** The column with the source record type of each row. */
  recordTypeColumn?: string
  /** The object's record types, when the step uses any. */
  recordTypes: readonly RecordType[]
}

/** `startStep` is the first step to load. `ids` holds the Salesforce ID of each row that an earlier load wrote, by its `rowName`. */
export type PlanRules = MatchRules & { startStep?: string; ids?: ReadonlyMap<string, string> }

/** Match a mapping to the org and the dataset. It reports every name that either of them lacks, before anything is written. */
export async function planLoad(org: Org, dataset: Dataset, mapping: Mapping, { startStep, ids = new Map(), ...rules }: PlanRules = {}): Promise<LoadStep[]> {
  if (startStep !== undefined && !mapping.some(([name]) => name === startStep)) throw new NimbaError('INVALID_OPTIONS', `The mapping has no step ${startStep} to start at.`)
  const { matched, problems } = await matchMapping(org, mapping, rules)
  const first = startStep === undefined ? 0 : matched.findIndex(({ name }) => name === startStep)
  if (first < 0 && !problems.length) throw new NimbaError('INVALID_OPTIONS', `The load cannot start at ${startStep}, because the org has no object for it.`)
  const steps = matched.map((step, index) => new StepPlanner(dataset, step, index < first, text => problems.push(`${step.name}: ${text}`), rules.drop).plan())
  problems.push(...danglingLookups(dataset, steps, ids, rules.drop))
  if (problems.length) throw new NimbaError('INVALID_MAPPING', problems.join('\n'))
  return steps
}

/** What keeps the org from taking the records of a mapping, whatever the dataset holds. */
export const checkMapping = async (org: Org, mapping: Mapping, rules: MatchRules = {}): Promise<string[]> => (await matchMapping(org, mapping, rules)).problems

async function matchMapping(org: Org, mapping: Mapping, { namespace, drop }: MatchRules): Promise<{ matched: MatchedStep[]; problems: string[] }> {
  const problems: string[] = []
  const matched: MatchedStep[] = []
  const { findObject, isReadOnly, fieldsOf } = await orgSchema(org, namespace)
  const lacks = ([name, { sf_object }]: Mapping[number]): string | undefined => {
    const object = findObject(sf_object)
    if (object && !isReadOnly(object)) return undefined
    return object ? `${name}: ${object} is not createable for this user.` : `${name}: the org has no object ${sf_object}.`
  }
  const loaded = mapping.filter(entry => {
    const reason = lacks(entry)
    if (reason) drop ? drop(`${reason} The step is left out.`) : problems.push(reason)
    return !reason || !drop
  })
  for (const [index, entry] of loaded.entries()) {
    const [name, step] = entry
    const object = findObject(step.sf_object)
    if (!object || lacks(entry)) continue
    const fields = await fieldsOf(object)
    matched.push(await matchStep(org, loaded, index, { object, fields, find: finderIn(fields, namespace) }, text => problems.push(`${name}: ${text}`), drop && (text => drop(`${name}: ${text}`))))
  }
  return { matched, problems }
}

type Report = (text: string) => void

async function matchStep(
  org: Org, mapping: Mapping, index: number, { object, fields: all, find }: { object: string; fields: readonly OrgField[]; find: MatchedStep['find'] }, problem: Report, drop?: Report,
): Promise<MatchedStep> {
  const [name, step] = mapping[index]!
  const keys = step.update_key.map(key => key.toLowerCase())
  /** The org's field, which this step must be allowed to write. A field that finds the records cannot be left out. */
  const orgField = (wanted: string, permissions: readonly ('createable' | 'updateable')[] = step.action === 'insert' ? ['createable'] : ['createable', 'updateable']) => {
    const field = find(wanted)
    const refusals = field ? permissions.filter(permission => !field[permission]).map(permission => `${object}.${wanted} is not ${permission} for this user.`)
      : [`${object}.${wanted} does not exist for this user.`]
    if (!refusals.length) return field
    if (!drop || keys.includes(wanted.toLowerCase())) {
      refusals.forEach(problem)
      return field
    }
    drop(`${refusals.join(' ')} The field is left out.`)
    return undefined
  }
  const fields = Object.entries(step.fields).filter(([wanted]) => !['id', 'recordtypeid', 'ispersonaccount'].includes(wanted.toLowerCase())).flatMap(([wanted, source]) => {
    const field = orgField(wanted)
    return field ? [{ field, source }] : []
  })
  const lastStepOf = (table: string) => mapping.findLastIndex(([, { table: loaded }]) => loaded === table)
  const lookups = Object.entries(step.lookups).flatMap(([wanted, { table: named, key_field: keyField, after }]) => {
    const missing = named.filter(target => lastStepOf(target) < 0)
    const tables = drop ? named.filter(target => !missing.includes(target)) : named
    if (!tables.length) {
      const field = find(wanted)
      if (field && isRequired(field)) problem(`${object} requires ${wanted}, and nothing loads ${missing.join(', ')}.`)
      else drop?.(`nothing loads ${missing.join(', ')}. The lookup ${wanted} is left out.`)
      return []
    }
    const afterStep = after === undefined ? -1 : mapping.findIndex(([other]) => other === after)
    const settledAfter = after === undefined || (drop && afterStep < 0) ? Math.max(...tables.map(lastStepOf)) : afterStep
    if (!drop && (missing.length || settledAfter < 0)) problem(`${wanted} refers to ${missing.join(', ') || after}, which the mapping does not load.`)
    const field = settledAfter < index ? orgField(wanted) : orgField(wanted, ['updateable'])
    return field ? [{ field, wanted, keyField, tables, settledAfter, mayBeEmpty: missing.length > 0 }] : []
  })
  const constants: Record<string, unknown> = Object.fromEntries(Object.entries(step.static).flatMap(([wanted, value]) => {
    const field = orgField(wanted)
    return field ? [[field.name, value]] : []
  }))
  const recordTypeColumn = recordTypeSource(step)
  const lacksRecordTypes = recordTypeColumn !== undefined && drop !== undefined && !find('RecordTypeId')
  if (lacksRecordTypes) drop(`${object} has no record types. The field RecordTypeId is left out.`)
  const recordTypes = step.record_type || recordTypeColumn ? await recordTypesOf(org, object, find('IsPersonAccount') !== undefined) : []
  if (step.record_type) {
    const type = recordTypes.find(({ DeveloperName }) => DeveloperName === step.record_type)
    if (type) constants.RecordTypeId = type.Id
    else problem(`${object} has no record type ${step.record_type}.`)
  }
  const [key] = step.update_key
  const known = step.action === 'upsert' && key?.toLowerCase() !== 'id' ? find(key!) : undefined
  if (known && !known.externalId && !known.idLookup) problem(`Salesforce cannot find a record by ${object}.${known.name}. Use etl_upsert.`)
  // An upsert may match every row, and then it needs no more than the mapping gives it.
  const given = new Set([...Object.keys(step.fields), ...Object.keys(step.lookups), ...Object.keys(step.static)].map(wanted => find(wanted)?.name))
  const left = step.action === 'insert' ? all.filter(field => isRequired(field) && !given.has(field.name)).map(field => field.name) : []
  if (left.length) (drop ?? problem)(`${object} requires ${left.join(', ')}, which the mapping does not load.`)
  return { name, step, index, object, find, fields, lookups, constants, recordTypes, recordTypeColumn: lacksRecordTypes ? undefined : recordTypeColumn }
}

const recordTypeSource = ({ fields }: MappingStep) => Object.entries(fields).find(([field]) => field.toLowerCase() === 'recordtypeid')?.[1]

/** Plans how one matched step loads its rows, and reports each problem it finds in the dataset. */
class StepPlanner {
  constructor(private readonly dataset: Dataset, private readonly matched: MatchedStep, private readonly skipped: boolean, private readonly problem: Report, private readonly drop?: Report) {}

  plan(): LoadStep {
    const { name, object, step, constants } = this.matched
    const { table, api, batch_size, bulk_mode, anchor_date } = step
    this.dataset.key(table)
    const fields = this.fields()
    const lookups = this.lookups()
    const conditions = [...step.filters]
    const marked = step.record_type && this.dataset.column(table, 'record_type')
    if (marked) conditions.push(`"${marked}" = ${sqlText(step.record_type!)}`)
    return {
      name, skipped: this.skipped, object, table, api, batch_size, bulk_mode, fields, lookups, constants,
      recordType: this.recordType(), days: anchor_date === undefined ? 0 : daysBetween(anchor_date, today()),
      ...this.people(conditions, lookups), upsert: this.upsert(fields, conditions),
    }
  }

  private column(...names: string[]) {
    const { table } = this.matched.step
    const found = this.dataset.column(table, ...names)
    if (!found) this.problem(`the table ${table} has no column ${names[0]}.`)
    return found
  }

  private fields(): KeyField[] {
    return this.matched.fields.flatMap(({ field, source }) => {
      const column = this.column(source)
      return column ? [{ field: field.name, column, type: field.type }] : []
    })
  }

  private lookups(): Lookup[] {
    return this.matched.lookups.flatMap(({ field, wanted, keyField, tables, settledAfter, mayBeEmpty }) => {
      const column = this.column(...keyField ? [keyField] : [], wanted, snakeCase(wanted))
      return column ? [{ field: field.name, column, tables, settledAfter, mayBeEmpty }] : []
    })
  }

  /** The dataset names the source org's record types in a table of their own. */
  private recordType(): LoadStep['recordType'] {
    const { dataset } = this
    const { object, step, recordTypes: targets, recordTypeColumn } = this.matched
    const column = recordTypeColumn && this.column(recordTypeColumn)
    if (!column) return undefined
    const names = [`${step.sf_object}_rt_mapping`, `${step.table}_rt_mapping`].find(table => dataset.column(table, 'developer_name'))
    const sources = names ? dataset.rows(names) : []
    const ids = new Map<string, string>()
    for (const id of new Set(dataset.rows(step.table, [`"${column}" <> ''`]).map(row => String(row[column])))) {
      const type = sources.find(row => row.record_type_id === id)
      // A person account and a business account may have record types with the same name.
      const target = targets.find(({ DeveloperName, IsPersonType }) => DeveloperName === type?.developer_name
        && (IsPersonType === undefined || isEmpty(type.is_person_type) || IsPersonType === isTrue(type.is_person_type)))
      if (target) ids.set(id, target.Id)
      else if (this.drop) this.drop(`${object} has no record type ${type?.developer_name ?? id}. Its rows get the default one.`)
      else this.problem(`${object} has no record type ${type?.developer_name ?? id}.`)
    }
    return { column, ids }
  }

  private upsert(fields: readonly KeyField[], conditions: readonly string[]): Upsert | undefined {
    const { step, find } = this.matched
    const { action, update_key, table } = step
    if (action === 'insert') return undefined
    const keys = update_key.flatMap(key => {
      const column = key.toLowerCase() === 'id' ? this.column(idColumn(step)!) : undefined
      return column ? { field: 'Id', column, type: 'id' } : fields.find(({ field }) => field === find(key)?.name) ?? []
    })
    const [key] = keys
    const known = key && key.field !== 'Id' && keys.length === 1 ? find(key.field) : undefined
    if (!key || !known || action === 'etl_upsert' || (!known.externalId && !known.idLookup)) return { keys }
    const empty = this.dataset.rows(table, conditions).filter(row => isEmpty(row[key.column])).length
    if (empty) this.problem(`${empty} row(s) of ${table} have no ${key.column} to find a record by.`)
    return { externalId: key.field }
  }

  /** Salesforce makes the contact of a person account itself, so its row is matched and not loaded. */
  private people(conditions: string[], lookups: readonly Lookup[]): Pick<LoadStep, 'conditions' | 'personContacts'> {
    const { dataset } = this
    const { object, step, index, find } = this.matched
    const column = ['Account', 'Contact'].includes(object) ? dataset.column(step.table, 'IsPersonAccount') : undefined
    const isPerson = `lower(coalesce("${column}", '')) IN ('true', '1')`
    if (!column || !dataset.rows(step.table, [...conditions, isPerson]).length) return { conditions }
    if (!find('IsPersonAccount')) this.problem('the dataset has person accounts, and the org does not allow them.')
    if (object === 'Account') return { conditions }
    const account = lookups.find(({ field, settledAfter }) => field === 'AccountId' && settledAfter < index)
    if (!account) this.problem('the contacts of person accounts need a lookup from AccountId to accounts that an earlier step loads.')
    return { conditions: [...conditions, `NOT ${isPerson}`], ...account && { personContacts: { conditions: [...conditions, isPerson], account } } }
  }
}

/** Lookups that would load empty, because no loaded row has the ID they hold. A Salesforce ID points to a record in the org. */
function danglingLookups(dataset: Dataset, steps: readonly LoadStep[], ids: ReadonlyMap<string, string>, drop?: Report): string[] {
  const loaded = new Set(ids.keys())
  for (const { table, conditions, personContacts, skipped } of steps) {
    if (skipped) continue
    const rows = [...dataset.rows(table, conditions), ...personContacts ? dataset.rows(table, personContacts.conditions) : []]
    for (const row of rows) loaded.add(rowName(table, row[dataset.key(table)]))
  }
  const start = steps.some(({ skipped }) => skipped) ? ' Load the steps before start_step from a database_url with reset_oids set to false, so that this load knows their IDs.' : ''
  return steps.flatMap(({ name, table, conditions, lookups }) => lookups.flatMap(({ field, column, tables, mayBeEmpty }) => {
    const missing = dataset.rows(table, conditions).filter(row => loaded.has(rowName(table, row[dataset.key(table)]))).map(row => row[column])
      .filter(value => !isEmpty(value) && !isSalesforceId(value) && !tables.some(target => loaded.has(rowName(target, value))))
    if (!missing.length) return []
    const text = `${name}: ${missing.length} row(s) have a ${field} that is no loaded row of ${tables.join(' or ')}, such as ${missing[0]}.`
    if (!mayBeEmpty) return [text + start]
    drop?.(`${text} It is left empty.`)
    return []
  }))
}

const snakeCase = (name: string) => name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()
