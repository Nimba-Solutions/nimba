import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { hasPackage, usesOf } from '../metadata/namespace.js'
import { ownComponents } from '../metadata/own-components.js'
import { exists, sourceFiles, sourcePath, withPackage } from '../metadata/source.js'
import type { Members } from '../metadata/xml.js'
import { requestUninstall } from '../packages/uninstall.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'
import { deleteComponents, deleteOwn, deletionOptions, type DeletionOptions } from './uninstall-metadata.js'

type Options = DeletionOptions & { path: string; namespace?: string | null; managed?: boolean }

export class UninstallBundles extends OrgTask<Options> {
  static override description = 'Delete what the folders inside a folder hold from the org, starting with the last folder. The files stay in the project.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The folder that holds the bundles.' },
    namespace: { type: ['string', 'null'], description: 'The namespace that replaces tokens such as %%%NAMESPACE%%% in names.' },
    managed: { type: 'boolean', description: 'Fill the tokens with the namespace. Defaults to whether the org has the package of namespace.' },
    filename_token: { type: 'string', enum: ['___NAMESPACE___'], description: 'Accepted for older CumulusCI projects. It is always ___NAMESPACE___.' },
    ...deletionOptions,
  }
  static override outputs = { components: { type: 'array' as const, description: 'The names to delete from each folder, by metadata type.' } }
  static installable: Installable = {
    repeatable: true,
    files: async (options, projectDir) => await exists(await sourcePath(options, projectDir)) ? sourceFiles(options, projectDir) : [],
  }

  async execute(): Promise<TaskResult> {
    const { namespace, managed, purge_on_delete: purge = true, dry_run: dryRun = false } = this.options
    const parent = await sourcePath(this.options, this.ctx.projectDir)
    const entries = await exists(parent) ? await readdir(parent, { withFileTypes: true }) : []
    const bundles = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse()
    if (!bundles.length) this.logger.info(`${this.options.path} holds no bundles.`)
    const uses = await usesOf(this.org, { namespace_inject: namespace ?? undefined, managed })
    const components: Members[] = []
    for (const bundle of bundles) {
      this.logger.info(`Uninstalling ${this.options.path}/${bundle}.`)
      components.push(await withPackage(join(parent, bundle), this.ctx.projectDir, async directory =>
        deleteOwn(this.org, await ownComponents(directory, uses), this.logger, { purge, dryRun })))
    }
    return { success: true, data: { components } }
  }
}

export class UninstallPackage extends OrgTask<{ namespace: string; purge_on_delete?: boolean }> {
  static override description = 'Uninstall a managed package from the org.'
  static override optionsSchema: OptionSpecs = {
    namespace: { type: 'string', required: true, minLength: 1, description: 'The namespace of the package.' },
    purge_on_delete: { type: 'boolean', default: true, description: 'Delete for good, without the recycle bin.' },
  }
  static override outputs = { uninstalled: { type: 'boolean' as const, description: 'False when the org did not have the package.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { namespace, purge_on_delete: purge = true } = this.options
    const installed = await hasPackage(this.org, namespace)
    if (installed) {
      await deleteComponents(this.org, { InstalledPackage: [namespace] }, this.logger, purge)
      // Salesforce does not find a second-generation package that way, and only warns.
      await requestUninstall(this.org, namespace, this.logger, this.ctx.signal)
    }
    this.logger.info(installed ? `Uninstalled ${namespace}.` : `The org does not have ${namespace}.`)
    return { success: true, data: { uninstalled: installed } }
  }
}
