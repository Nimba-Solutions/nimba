import { resolve } from 'node:path'
import { deepMerge, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { deployFiles } from '../metadata/deploy-files.js'
import { versionFor, type ApiVersion } from '../metadata/metadata-api.js'
import { settingsPackage } from '../packages/build-org.js'
import { readShape, type ScratchShape } from '../salesforce/scratch-definition.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = { definition_file?: string; settings?: ScratchShape; object_settings?: ScratchShape; api_version?: ApiVersion }

export class DeployOrgSettings extends OrgTask<Options> {
  static override description = 'Apply the settings of a scratch org definition file, or settings from the options, to the org.'
  static override optionsSchema: OptionSpecs = {
    definition_file: { type: 'string', description: 'A scratch org definition file. Only its settings and objectSettings are used.' },
    settings: { type: 'object', description: 'Settings to apply, as in a scratch org definition file. They win over the ones in the file.' },
    object_settings: { type: 'object', description: 'objectSettings to apply, as in a scratch org definition file. They win over the ones in the file.' },
    api_version: { type: ['string', 'number'], description: "The API version whose settings these are. Defaults to the org's latest." },
  }
  static installable: Installable = { files: async ({ definition_file: file }) => typeof file === 'string' ? [file] : [], repeatable: true }

  async execute(): Promise<TaskResult> {
    const { definition_file: file, settings, object_settings: objectSettings, api_version: version } = this.options
    const { settings: base, objectSettings: objectBase } = file === undefined ? {} : readShape(resolve(this.ctx.projectDir, file))
    const shape = Object.fromEntries(Object.entries({ settings: deepMerge(base, settings), objectSettings: deepMerge(objectBase, objectSettings) })
      .filter(([, value]) => Object.keys(value ?? {}).length)) as ScratchShape
    if (!Object.keys(shape).length) {
      this.logger.info('There are no settings to apply.')
      return { success: true }
    }
    await deployFiles(this.org, await settingsPackage(shape, versionFor(this.org, version)), this.logger)
    return { success: true }
  }
}
