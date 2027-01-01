import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { inTemporaryFolder, retrieveMembers } from './metadata-api.js'
import { componentsIn, namesOf, packageable } from './package-xml.js'
import { exists } from './source.js'
import { readManifest, type Members } from './xml.js'

/** What a metadata-format folder holds and its package.xml lists. */
export async function componentsOf(directory: string): Promise<Members> {
  const manifest = join(directory, 'package.xml')
  const listed = await exists(manifest) ? readManifest(await readFile(manifest, 'utf8')) : {}
  const all = packageable(await componentsIn(directory, namesOf(listed)), listed.CustomObject)
  return Object.fromEntries(Object.entries(all).map(([type, names]) => [type, names.filter(name => name !== '*')] as const).filter(([, names]) => names.length))
}

/** Which of these components the org already has. Settings never count, because every org has all of its settings. */
export async function existingComponents(org: Org, { Settings: _, ...members }: Members): Promise<Members> {
  if (!Object.keys(members).length) return {}
  const wanted = new Map(Object.entries(members).map(([type, names]) => [type, new Set(names)]))
  const { missing } = await inTemporaryFolder(folder => retrieveMembers(org, members, folder))
  for (const [type, name] of missing.map(notInOrg)) {
    if (name === undefined) wanted.delete(type)
    else wanted.get(type)?.delete(name)
  }
  return Object.fromEntries([...wanted].filter(([, names]) => names.size).map(([type, names]) => [type, [...names].sort()]))
}

/** The component that Salesforce says it cannot find, or only the type when the org does not have that. */
function notInOrg(problem: string): [type: string, name?: string] {
  const [, type, name] = /^Entity of type '(.+?)' named '(.+)' cannot be found$/.exec(problem) ?? []
  if (type) return [type, name]
  const [, unknown] = /^Entity type: '(.+)' is unknown$/.exec(problem) ?? []
  if (unknown) return [unknown]
  throw new NimbaError('RETRIEVE_FAILED', `Nimba cannot tell which components the org has. Salesforce says: ${problem}`)
}
