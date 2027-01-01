import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { deployPackage, inTemporaryFolder } from '../metadata/metadata-api.js'
import { packageElements } from '../metadata/package-xml.js'
import { writeManifest } from '../metadata/xml.js'
import { OrgTask } from './task.js'

export class CreatePackage extends OrgTask<{ package: string; api_version: string }> {
  static override description = 'Create an empty first-generation package in the org. A package with the same name stays as it is.'
  static override optionsSchema: OptionSpecs = {
    package: { type: 'string', required: true, minLength: 1, description: 'The name of the package.' },
    api_version: { type: 'string', required: true, pattern: '^\\d+\\.0$', description: 'The API version of the package, such as 64.0.' },
  }

  async execute(): Promise<TaskResult> {
    const { package: name, api_version } = this.options
    await inTemporaryFolder(async folder => {
      await writeFile(join(folder, 'package.xml'), writeManifest({}, api_version, packageElements({ name })))
      await deployPackage(this.org, folder, this.logger)
    })
    this.logger.info(`The org has the package ${name}.`)
    return { success: true }
  }
}
