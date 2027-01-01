import { cp, mkdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { findProfiles, retrieveWholeProfiles, type Profile } from '../metadata/profiles.js'
import { exists, sourcePath } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import { OrgTask } from './task.js'

type Options = { profiles: List; path?: string; strict_mode?: boolean }

export class RetrieveProfile extends OrgTask<Options> {
  static override description = 'Retrieve whole profiles, with their access to every class, page, app, object, tab, permission, data source and flow.'
  static override optionsSchema: OptionSpecs = {
    profiles: listOption('The profiles to retrieve, by API name such as Admin, or by label such as System Administrator.', true),
    path: { type: 'string', description: 'The folder that gets the profiles. Defaults to main/default in the default package directory of sfdx-project.json.' },
    strict_mode: { type: 'boolean', default: true, description: 'Fail when the org lacks one of the profiles. False retrieves the others.' },
  }
  static override outputs = { profiles: { type: 'array' as const, description: 'The API names of the profiles that were retrieved.' } }

  async execute(): Promise<TaskResult> {
    const folder = await this.folder()
    const profiles = await this.find(toList(this.options.profiles))
    const names = await inTemporaryFolder(async temporary => {
      const retrieved = await retrieveWholeProfiles(this.org, profiles, temporary)
      const target = join(folder, 'profiles')
      await mkdir(target, { recursive: true })
      const isMetadataFormat = await exists(join(folder, 'package.xml'))
      for (const { path } of retrieved) {
        const file = basename(path)
        // A profile that the folder has keeps its file name, whichever format that is.
        const plain = isMetadataFormat || await exists(join(target, file))
        await cp(path, join(target, plain ? file : `${file}-meta.xml`))
      }
      return retrieved.map(({ name }) => name)
    })
    this.logger.info(`Retrieved ${names.join(', ')} into ${folder}.`)
    return { success: true, data: { profiles: names } }
  }

  private async folder(): Promise<string> {
    const { path } = this.options
    const folder = await sourcePath(this.options, this.ctx.projectDir)
    if (!await exists(folder)) throw new NimbaError('PATH_NOT_FOUND', `There is no folder at ${folder}.`)
    return path === undefined || await this.isPackageDirectory(folder) ? join(folder, 'main', 'default') : folder
  }

  private async isPackageDirectory(folder: string): Promise<boolean> {
    if (!await exists(join(this.ctx.projectDir, 'sfdx-project.json'))) return false
    const { SfProject } = await import('@salesforce/core')
    return (await SfProject.resolve(this.ctx.projectDir)).getPackageDirectories().some(({ fullPath }) => resolve(fullPath) === folder)
  }

  private async find(wanted: string[]): Promise<Profile[]> {
    if (!wanted.length) throw new NimbaError('INVALID_OPTIONS', 'Name at least one profile.')
    const { profiles, absent } = await findProfiles(this.org, wanted)
    if (absent.length) {
      const message = `The org has no profile ${absent.join(', ')}.`
      if (this.options.strict_mode !== false || !profiles.length) throw new NimbaError('PROFILE_NOT_FOUND', message)
      this.logger.warn(message)
    }
    return profiles
  }
}
