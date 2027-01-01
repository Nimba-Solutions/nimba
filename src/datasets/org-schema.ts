import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { nameFinder, type Namespace } from './org-names.js'

export type OrgField = Awaited<ReturnType<Org['connection']['describe']>>['fields'][number]
/** How to match a mapping to an org. With `drop`, what the org lacks is left out and told to `drop`. Otherwise it is a problem. */
export type MatchRules = { namespace?: Namespace; drop?: (text: string) => void }
export type RecordType ={ Id: string; DeveloperName: string; IsPersonType?: boolean }

/** Finds the org's objects, and the fields of one, by the names a project uses for them. */
export async function orgSchema(org: Org, namespace?: Namespace) {
  const { sobjects } = await org.connection.describeGlobal()
  const fieldsOf = async (object: string): Promise<OrgField[]> => (await org.connection.describe(object)).fields
  return {
    findObject: nameFinder(sobjects.map(object => object.name), namespace),
    /** Whether the user may not create any records of an object that the org has. */
    isReadOnly: (object: string) => sobjects.find(({ name }) => name === object)?.createable === false,
    fieldsOf,
    fieldFinder: async (object: string) => finderIn(await fieldsOf(object), namespace),
  }
}

export function finderIn(fields: readonly OrgField[], namespace?: Namespace): (name: string) => OrgField | undefined {
  const find = nameFinder(fields.map(field => field.name), namespace)
  return name => {
    const found = find(name)
    return fields.find(field => field.name === found)
  }
}

/** Whether Salesforce refuses a new record that lacks the field. */
export const isRequired = ({ createable, nillable, defaultedOnCreate, defaultValue }: OrgField) => createable && nillable === false && !defaultedOnCreate && (defaultValue ?? null) === null

/** An object's record types. `persons` says whether the org has person accounts, because only then can they be told apart. */
export const recordTypesOf = (org: Org, object: string, persons: boolean) => org.query<RecordType>(
  `SELECT Id, DeveloperName${persons ? ', IsPersonType' : ''} FROM RecordType WHERE SobjectType = ${quote(object)}`)
