import type { Logger, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { deployFiles } from '../metadata/deploy-files.js'
import type { ApiVersion } from '../metadata/metadata-api.js'
import { writeManifest, writeXml } from '../metadata/xml.js'
import type { Org } from '../salesforce/org.js'
import { editVersion, flag, versionOption } from './edit-metadata.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

const Records = z.array(z.strictObject({
  full_name: z.string().regex(/^[A-Za-z]\w*$/, 'A name starts with a letter, and holds letters, digits and _.'),
  url: z.string(), is_active: flag, description: z.string().default(''), disable_protocol_security: flag.default(false),
})).min(1)

export class AddRemoteSiteSettings extends OrgTask<{ records: unknown[]; api_version?: ApiVersion | null }> {
  static override description = 'Create remote sites, which Apex may call. A site with the same name is replaced.'
  static override optionsSchema: OptionSpecs = {
    records: { type: 'array', required: true, description: 'The sites to create. Each needs full_name, url and is_active, and may set description and disable_protocol_security.' },
    ...versionOption,
  }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { success, data: records, error } = Records.safeParse(this.options.records)
    if (!success) throw new NimbaError('INVALID_OPTIONS', z.prettifyError(error))
    await deployRemoteSites(this.org, records, editVersion(this.org, this.options.api_version), this.logger)
    return { success: true }
  }
}

/** Create remote sites, or replace those with the same name. */
export async function deployRemoteSites(org: Org, sites: z.infer<typeof Records>, version: string, logger: Logger): Promise<void> {
  const names = sites.map(site => site.full_name)
  await deployFiles(org, [
    ['package.xml', writeManifest({ RemoteSiteSetting: names }, version)],
    ...sites.map(({ full_name: name, url, is_active: active, description, disable_protocol_security: insecure }) => [
      `remoteSiteSettings/${name}.remoteSite`,
      writeXml('RemoteSiteSetting', { description, disableProtocolSecurity: String(insecure), isActive: String(active), url }),
    ] as const),
  ], logger)
  logger.info(`Created the remote sites ${names.join(', ')}.`)
}
