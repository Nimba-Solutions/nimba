import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { NimbaError } from '../errors.js'
import type { Org, Row } from '../salesforce/org.js'
import { quoteAll } from '../salesforce/soql.js'
import { retrieveMembers, type ApiVersion } from './metadata-api.js'
import { exists } from './source.js'
import { decodeName, type Members } from './xml.js'

export type Profile = { id: string; fullName: string }

/** Where the name of each kind of component that SetupEntityAccess gives access to is found. */
const entities: Record<string, { type: string; object: string; id: string; name: string; namespaced: boolean }> = {
  ApexClass: { type: 'ApexClass', object: 'ApexClass', id: 'Id', name: 'Name', namespaced: true },
  ApexPage: { type: 'ApexPage', object: 'ApexPage', id: 'Id', name: 'Name', namespaced: true },
  CustomPermission: { type: 'CustomPermission', object: 'CustomPermission', id: 'Id', name: 'DeveloperName', namespaced: true },
  TabSet: { type: 'CustomApplication', object: 'AppMenuItem', id: 'ApplicationId', name: 'Name', namespaced: true },
  ConnectedApplication: { type: 'CustomApplication', object: 'AppMenuItem', id: 'ApplicationId', name: 'Name', namespaced: true },
  ExternalDataSource: { type: 'ExternalDataSource', object: 'ExternalDataSource', id: 'Id', name: 'DeveloperName', namespaced: true },
  FlowDefinition: { type: 'Flow', object: 'FlowDefinitionView', id: 'DurableId', name: 'ApiName', namespaced: false },
}
/** Keeps a query short enough for a URL. */
const idsPerQuery = 200

/** The profiles the org has, by API name or label. Salesforce lists the two in different places, and only the ID is in both. */
export async function findProfiles(org: Org, wanted: string[]): Promise<{ profiles: Profile[]; absent: string[] }> {
  const [listed, labels] = await Promise.all([
    org.connection.metadata.list({ type: 'Profile' }),
    org.query<{ Id: string; Name: string }>('SELECT Id, Name FROM Profile'),
  ])
  const labelOf = new Map(labels.map(({ Id, Name }) => [Id, Name]))
  const found = wanted.map(name => listed.find(profile => decodeName(profile.fullName) === name) ?? listed.find(profile => labelOf.get(profile.id) === name))
  return { profiles: [...new Set(found)].filter(profile => profile !== undefined), absent: wanted.filter((_, index) => !found[index]) }
}

/** Retrieve profiles with everything they give access to into a temporary folder. Returns the name and the metadata-format file of each. */
export async function retrieveWholeProfiles(org: Org, profiles: Profile[], temporary: string, version?: ApiVersion): Promise<{ name: string; path: string }[]> {
  const members = { ...await access(org, profiles), Profile: profiles.map(profile => profile.fullName) }
  const { folder, missing } = await retrieveMembers(org, members, temporary, version)
  const source = join(folder, 'profiles')
  const files = await exists(source) ? await readdir(source) : []
  if (files.length < profiles.length) throw new NimbaError('RETRIEVE_FAILED', [`Salesforce returned ${files.length} of ${profiles.length} profiles.`, ...missing].join('\n'))
  return files.map(file => ({ name: decodeName(file.replace(/\.profile$/, '')), path: join(source, file) }))
}

/** What the profiles give access to. Salesforce leaves out of a profile what the request does not name. */
async function access(org: Org, profiles: Profile[]): Promise<Members> {
  const parents = `WHERE Parent.ProfileId IN (${quoteAll(profiles.map(profile => profile.id))})`
  const [setup, objects, tabs] = await Promise.all([
    org.query<{ SetupEntityId: string; SetupEntityType: string }>(`SELECT SetupEntityId, SetupEntityType FROM SetupEntityAccess ${parents}`),
    org.query<{ SobjectType: string }>(`SELECT SobjectType FROM ObjectPermissions ${parents}`),
    org.query<{ Name: string }>(`SELECT Name FROM PermissionSetTabSetting ${parents}`),
  ])
  const members = new Map([['CustomObject', new Set(objects.map(row => row.SobjectType))], ['CustomTab', new Set(tabs.map(row => row.Name))]])
  for (const [kind, { type, object, id, name, namespaced }] of Object.entries(entities)) {
    const ids = [...new Set(setup.flatMap(row => row.SetupEntityType === kind ? [row.SetupEntityId] : []))]
    const names = members.get(type) ?? new Set()
    for (let start = 0; start < ids.length; start += idsPerQuery) {
      const rows = await org.query<Row>(
        `SELECT ${name}${namespaced ? ', NamespacePrefix' : ''} FROM ${object} WHERE ${id} IN (${quoteAll(ids.slice(start, start + idsPerQuery))})`)
      for (const row of rows) names.add(row.NamespacePrefix ? `${row.NamespacePrefix}__${row[name]}` : String(row[name]))
    }
    members.set(type, names)
  }
  return Object.fromEntries([...members].flatMap(([type, names]) => names.size ? [[type, [...names]]] : []))
}
