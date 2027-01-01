import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { readManifest, writeManifest } from '../metadata/xml.js'
import { componentsIn, namesOf, packageable, packageElements, removeUnlisted, type PackageSettings } from '../metadata/package-xml.js'
import { ownComponents } from '../metadata/own-components.js'
import { ProjectFiles } from './project-files.js'

export class RemoveUnwantedComponents extends ProjectFiles<{ path: string; package_xml: string }> {
  static override description = 'Remove the components of a metadata-format folder that a package.xml file does not list.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The metadata-format folder.' },
    package_xml: { type: 'string', required: true, description: 'The package.xml file that lists what stays.' },
  }
  static override outputs = { removed: { type: 'array' as const, description: 'The type and name of each component that was removed.' } }

  async execute(): Promise<TaskResult> {
    const { path, package_xml: manifest } = this.options
    const listed = namesOf(readManifest(await readFile(resolve(this.ctx.projectDir, manifest), 'utf8')))
    const removed = await removeUnlisted(await this.folder(path), listed)
    this.logger.info(removed.length ? `Removed:\n${removed.join('\n')}` : `${manifest} lists everything in ${path}.`)
    return { success: true, data: { removed } }
  }
}

type Options = {
  path: string; package: PackageSettings & { api_version: string }; managed?: boolean
  output?: string; package_name?: string; delete?: boolean; install_class?: string; uninstall_class?: string
}

export class UpdatePackageXml extends ProjectFiles<Options> {
  static override description = 'Write the package.xml of a metadata-format folder from the components in it.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The metadata-format folder.' },
    package: { type: 'object', required: true, description: 'The package, with name, name_managed, install_class, uninstall_class and api_version.' },
    managed: { type: 'boolean', default: false, description: 'Write it for the org that builds the managed package, with name_managed and the install classes.' },
    output: { type: 'string', description: 'The file to write. Defaults to package.xml in the folder.' },
    package_name: { type: 'string', description: 'The name to write in place of the name in package.' },
    delete: { type: 'boolean', default: false, description: 'List only what can be deleted, for a destructiveChanges.xml file. Set output too, or it replaces package.xml.' },
    install_class: { type: 'string', description: 'The post-install class, in place of the one in package. Needs managed.' },
    uninstall_class: { type: 'string', description: 'The uninstall class, in place of the one in package. Needs managed.' },
  }

  async execute(): Promise<TaskResult> {
    const { package: settings, managed, output, package_name: name = managed && settings.name_managed || settings.name, delete: deletes } = this.options
    const { install_class = settings.install_class, uninstall_class = settings.uninstall_class } = this.options
    const folder = await this.folder(this.options.path)
    const members = deletes ? (await ownComponents(folder)).own : packageable(await componentsIn(folder))
    await writeFile(output === undefined ? join(folder, 'package.xml') : resolve(this.ctx.projectDir, output),
      writeManifest(members, settings.api_version, packageElements({ name, ...managed && { install_class, uninstall_class } })))
    return { success: true }
  }
}
