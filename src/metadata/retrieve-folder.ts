import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import type { SfProject } from '@salesforce/core'
import type { ComponentSet, RetrieveResult } from '@salesforce/source-deploy-retrieve'
import { NimbaError } from '../errors.js'
import { beginJob } from '../salesforce/jobs.js'
import type { Org } from '../salesforce/org.js'
import { finished, inTemporaryFolder, notRetrieved } from './metadata-api.js'
import { injectNamespace, tokenizeNamespace } from './namespace.js'
import { completeManifest } from './package-xml.js'
import { findProfiles, retrieveWholeProfiles } from './profiles.js'
import { changeFiles, convert, exists } from './source.js'
import { decodeName } from './xml.js'

/**
 * Retrieve components, and merge them into the ones that source-format folders already hold. New ones go to `output`.
 * With `wholeProfiles`, a profile gets everything it gives access to, and not only its access to the other components.
 */
export async function retrieveSource(org: Org, components: ComponentSet, folders: string[], output: string, wholeProfiles = false) {
  const { ComponentSet } = await import('@salesforce/source-deploy-retrieve')
  const local = ComponentSet.fromSource({ fsPaths: folders, include: components })
  local.sourceApiVersion = components.sourceApiVersion
  for (const component of components) local.add(component)
  const job = await beginJob(org, 'retrieve')
  const transfer = await local.retrieve({ usernameOrConnection: org.connection, output, merge: true })
  await job?.accepted(transfer.id)
  const result = await finished(transfer)
  await job?.finish(result.response.success)
  const missing = notRetrieved(result.response)
  if (wholeProfiles) await completeProfiles(org, result, components.sourceApiVersion)
  return { result, missing }
}

/** Replace the profiles that a retrieve wrote with whole ones. */
async function completeProfiles(org: Org, result: RetrieveResult, version?: string) {
  const { ComponentStatus } = await import('@salesforce/source-deploy-retrieve')
  const written = new Map(result.getFileResponses().flatMap(({ type, fullName, filePath, state }) =>
    type === 'Profile' && filePath && state !== ComponentStatus.Failed ? [[decodeName(fullName), filePath] as const] : []))
  if (!written.size) return
  const { profiles, absent } = await findProfiles(org, [...written.keys()])
  if (absent.length) throw new NimbaError('PROFILE_NOT_FOUND', `The org does not list the profile ${absent.join(', ')}, so it cannot be retrieved whole.`)
  await inTemporaryFolder(async temporary => {
    for (const { name, path } of await retrieveWholeProfiles(org, profiles, temporary, version)) await cp(path, written.get(name)!)
  })
}

type FolderRetrieve = {
  org: Org; project: SfProject; components: ComponentSet; folder: string; namespace?: string | null
  /** Write source format, whatever the folder has. */
  asSource?: boolean
  wholeProfiles?: boolean
}

/**
 * Retrieve components into a folder in the format it has, which is the metadata format for a new one. It works on a copy
 * without namespace tokens, and writes back only the files that the retrieve changed. `written` runs after that.
 * Returns Salesforce's reason for each component it left out.
 */
export async function retrieveIntoFolder(
  { org, project, components, folder, namespace, asSource = false, wholeProfiles }: FolderRetrieve, written: (result: RetrieveResult) => Promise<void>,
): Promise<string[]> {
  const isSource = asSource || !await exists(join(folder, 'package.xml')) && (project.getPackageFromPath(folder) !== undefined || await holdsComponents(folder))
  return inTemporaryFolder(async temporary => {
    const within = (name: string) => join(temporary, name)
    const [copy, converted, before, after, changed] = [within('copy'), within('converted'), within('before'), within('after'), within('changed')]
    for (const directory of [copy, converted, before, after, changed]) await mkdir(directory)
    if (await exists(folder)) await cp(folder, copy, { recursive: true })
    if (namespace) await changeFiles(copy, [injectNamespace({ namespace, managed: true, namespacedOrg: false })])
    const source = isSource ? copy : converted
    // The library merges custom labels only into a package directory of a project.
    await writeFile(within('sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: basename(source), default: true }] }))
    if (!isSource) await convert(copy, 'source', source)
    const inOwnFormat = (directory: string) => isSource ? cp(source, directory, { recursive: true }) : convert(source, 'metadata', directory)
    await inOwnFormat(before)
    const { SfProject } = await import('@salesforce/core')
    const { fullPath } = (await SfProject.resolve(temporary)).getDefaultPackage()
    const { result, missing } = await retrieveSource(org, components, [fullPath], fullPath, wholeProfiles)
    await inOwnFormat(after)
    await copyDifferences(before, after, changed)
    if (namespace) await changeFiles(changed, [tokenizeNamespace(namespace)])
    await cp(changed, folder, { recursive: true })
    if (!isSource) await completeManifest(folder, org.connection.getApiVersion())
    await written(result)
    return missing
  })
}

async function holdsComponents(folder: string): Promise<boolean> {
  const { ComponentSet } = await import('@salesforce/source-deploy-retrieve')
  return await exists(folder) && ComponentSet.fromSource(folder).size > 0
}

/** Copy the files of `after` that `before` lacks or has with other content. The package.xml is written separately. */
async function copyDifferences(before: string, after: string, target: string) {
  for (const entry of await readdir(after, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    const name = relative(after, path)
    if (!entry.isFile() || name === 'package.xml') continue
    const old = join(before, name)
    if (await exists(old) && (await readFile(old)).equals(await readFile(path))) continue
    await cp(path, join(target, name))
  }
}
