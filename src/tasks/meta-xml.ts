import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { versionText, type ApiVersion } from '../metadata/metadata-api.js'
import { sourcePath } from '../metadata/source.js'
import { parseVersion } from '../packages/versions.js'
import { resolutionOptions, withDependencies, type ResolutionOptions } from './dependency-options.js'
import { changedFiles, ProjectFiles, replaceInFiles } from './project-files.js'

/** Change the `-meta.xml` files of a folder, and leave the rest of their text as it is. */
abstract class MetaXml<Own> extends ProjectFiles<{ dir?: string } & Own> {
  static override optionsSchema: OptionSpecs = {
    dir: { type: 'string', description: 'The folder to search, with its subfolders. Defaults to the default package directory in sfdx-project.json.' },
  }
  static override outputs = changedFiles

  protected async change(change: (text: string) => string): Promise<TaskResult> {
    const changed = await replaceInFiles(await this.folder(await sourcePath({ path: this.options.dir }, this.ctx.projectDir)), /-meta\.xml$/, change)
    this.logger.info(`Changed ${changed} file(s).`)
    return { success: true, data: { changed } }
  }
}

/** Set the text of the first element with a tag. */
const setText = (xml: string, tag: string, text: string) => xml.replace(new RegExp(`(<${tag}>)[^<]*(?=</${tag}>)`), (_, open: string) => open + text)

export class UpdateMetaXmlApiVersion extends MetaXml<{ version: ApiVersion }> {
  static override description = 'Set the API version in -meta.xml files.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema, version: { type: ['string', 'number'], required: true, description: 'The API version, such as 67.0.' },
  }

  protected override validate() {
    if (!/^\d+(\.0)?$/.test(String(this.options.version))) throw new NimbaError('INVALID_OPTIONS', `"${this.options.version}" is not an API version. Write one as 67.0.`)
  }

  execute(): Promise<TaskResult> {
    return this.change(text => setText(text, 'apiVersion', versionText(this.options.version)))
  }
}

export class UpdateMetaXmlDependencies extends MetaXml<ResolutionOptions & { dependencies: unknown[] }> {
  static override description = 'Set the package versions in -meta.xml files to the ones that the project depends on.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema,
    dependencies: { type: 'array', required: true, description: 'The dependencies, as update_dependencies takes them.' },
    ...resolutionOptions,
  }

  async execute(): Promise<TaskResult> {
    const { dir: _, dependencies, ...resolution } = this.options
    // A dependency that only has a version ID does not say which namespace and number it is.
    const { projectDir, devHub } = this.ctx
    const versions = await withDependencies(dependencies, resolution, { projectDir, devHub, logger: this.logger }, async items =>
      new Map(items.flatMap(item => item.type === 'package' && 'namespace' in item.version ? [[item.version.namespace, parseVersion(item.version.version)] as const] : [])))
    return this.change(text => text.replace(/<packageVersions>[\s\S]*?<\/packageVersions>/g, entry => {
      const version = versions.get(/<namespace>\s*(\w+)\s*<\/namespace>/.exec(entry)?.[1] ?? '')
      return version ? setText(setText(entry, 'majorNumber', String(version.major)), 'minorNumber', String(version.minor)) : entry
    }))
  }
}
