import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { deployPackage, inTemporaryFolder, retrievePackage } from '../metadata/metadata-api.js'
import { injectNamespace, type NamespaceUse } from '../metadata/namespace.js'
import { ownComponents } from '../metadata/own-components.js'
import { componentsIn, namesOf, type ComponentNames } from '../metadata/package-xml.js'
import { changeFiles, sourceFiles, sourcePath, withPackage } from '../metadata/source.js'
import { readManifest, writeManifest, type Members } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

export type DeletionOptions = { purge_on_delete?: boolean; dry_run?: boolean }
export const deletionOptions: OptionSpecs = {
  purge_on_delete: { type: 'boolean', default: true, description: 'Delete for good, without the recycle bin. A production org always uses the recycle bin.' },
  dry_run: { type: 'boolean', default: false, description: 'Show what would be deleted, and delete nothing.' },
}
const outputs = { components: { type: 'object' as const, description: 'The names to delete, by metadata type.' } }
const packageOption: OptionSpecs = { package: { type: 'string', required: true, description: 'The name of the package in the org.' } }

type IncrementalOptions = DeletionOptions & { path?: string; package: string; ignore?: Members; ignore_types?: List }

export class UninstallPackagedIncremental extends OrgTask<IncrementalOptions> {
  static override description = 'Delete the components of a package in the org that the project no longer has.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', description: 'The folder to compare with the org. Defaults to the default package directory in sfdx-project.json.' },
    ...packageOption,
    ignore: { type: 'object', description: 'Components to keep, as lists of names by metadata type.' },
    ignore_types: { ...listOption('Metadata types to keep.'), default: ['RecordType', 'CustomObjectTranslation'] },
    ...deletionOptions,
  }
  static override outputs = outputs
  static installable: Installable = { repeatable: true, files: sourceFiles }

  async execute(): Promise<TaskResult> {
    const { package: packageName, purge_on_delete: purge = true, dry_run: dryRun = false } = this.options
    const local = await withPackage(await sourcePath(this.options, this.ctx.projectDir), this.ctx.projectDir, localMembers)
    const components = await withPackageOfOrg(this.org, packageName, async folder => this.surplus(readManifest(await readFile(join(folder, 'package.xml'), 'utf8')), local))
    await deleteListed(this.org, components, this.logger, { purge, dryRun })
    return { success: true, data: { components } }
  }

  private surplus(inOrg: Members, local: ComponentNames): Members {
    const { ignore = {} } = this.options
    const kept = toList(this.options.ignore_types)
    return Object.fromEntries(Object.entries(inOrg)
      .filter(([type]) => !kept.includes(type) && !local.get(type)?.has('*'))
      .map(([type, names]) => [type, names.filter(name => !local.get(type)?.has(name) && !ignore[type]?.includes(name))] as const)
      .filter(([, names]) => names.length))
  }
}

export class UninstallPackaged extends OrgTask<DeletionOptions & { package: string }> {
  static override description = 'Delete every component of an unmanaged package from the org.'
  static override optionsSchema: OptionSpecs = { ...packageOption, ...deletionOptions }
  static override outputs = outputs
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { package: packageName, purge_on_delete: purge = true, dry_run: dryRun = false } = this.options
    const found = await withPackageOfOrg(this.org, packageName, folder => ownComponents(folder, noNamespace))
    return { success: true, data: { components: await deleteOwn(this.org, found, this.logger, { purge, dryRun }) } }
  }
}

export class UninstallSource extends OrgTask<DeletionOptions & { path?: string }> {
  static override description = 'Delete what a folder holds from the org. The files stay in the project.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', description: 'The folder. Defaults to the default package directory in sfdx-project.json.' },
    ...deletionOptions,
  }
  static override outputs = outputs
  static installable: Installable = { repeatable: true, files: sourceFiles }

  async execute(): Promise<TaskResult> {
    const { purge_on_delete: purge = true, dry_run: dryRun = false } = this.options
    const found = await withPackage(await sourcePath(this.options, this.ctx.projectDir), this.ctx.projectDir, async directory => {
      // The folder is the package, so a component with the package's namespace in its name belongs to it.
      await changeFiles(directory, [injectNamespace(noNamespace)])
      return ownComponents(directory, noNamespace)
    })
    return { success: true, data: { components: await deleteOwn(this.org, found, this.logger, { purge, dryRun }) } }
  }
}

const noNamespace: NamespaceUse = { namespace: '', managed: false, namespacedOrg: false }

/** Retrieve a package of the org into a temporary folder, use it, and delete the folder. */
const withPackageOfOrg = <T>(org: Org, name: string, use: (folder: string) => Promise<T>) => inTemporaryFolder(async directory => {
  const { folder, missing } = await retrievePackage(org, name, directory)
  if (missing.length) throw new NimbaError('RETRIEVE_FAILED', missing.join('\n'))
  return use(folder)
})

type Deletion = { purge: boolean; dryRun: boolean }

/** Delete the components that a folder adds to the org, and say which ones stay. Returns what it deleted. */
export async function deleteOwn(org: Org, { own, kept }: { own: Members; kept: string[] }, logger: Logger, deletion: Deletion): Promise<Members> {
  if (kept.length) logger.info(`These stay, because they belong to something else or Salesforce cannot delete them: ${kept.join(', ')}.`)
  await deleteListed(org, own, logger, deletion)
  return own
}

async function deleteListed(org: Org, components: Members, logger: Logger, { purge, dryRun }: Deletion) {
  const names = Object.entries(components).flatMap(([type, members]) => members.map(member => `${type}: ${member}`))
  logger.info(names.length ? `${dryRun ? 'Would delete' : 'Deleting'}:\n${names.join('\n')}` : 'There is nothing to delete.')
  if (names.length && !dryRun) await deleteComponents(org, components, logger, purge)
}

/** Salesforce refuses to purge in a production org, unless it is a Developer Edition, such as a packaging org. */
async function canPurge(org: Org): Promise<boolean> {
  if (org.identity.kind !== 'production') return true
  const [row] = await org.query<{ OrganizationType: string }>('SELECT OrganizationType FROM Organization')
  return row?.OrganizationType === 'Developer Edition'
}

export function deleteComponents(org: Org, components: Members, logger: Logger, purgeOnDelete: boolean) {
  return inTemporaryFolder(async directory => {
    const version = org.connection.getApiVersion()
    await writeFile(join(directory, 'package.xml'), writeManifest({}, version))
    await writeFile(join(directory, 'destructiveChanges.xml'), writeManifest(components, version))
    await deployPackage(org, directory, logger, { purgeOnDelete: purgeOnDelete && await canPurge(org) })
  })
}

/** What a package folder lists or holds, with its namespace tokens removed. */
export async function localMembers(directory: string): Promise<ComponentNames> {
  await changeFiles(directory, [injectNamespace(noNamespace)])
  return componentsIn(directory, namesOf(readManifest(await readFile(join(directory, 'package.xml'), 'utf8'))))
}
