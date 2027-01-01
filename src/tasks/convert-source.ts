import { cp, readdir, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { convert, exists, sourcePath, toMetadataFormat } from '../metadata/source.js'
import { ProjectFiles } from './project-files.js'

const outputs = { components: { type: 'integer' as const, description: 'How many components were converted.' } }

export class ConvertToSourceFormat extends ProjectFiles<{ src_dir?: string }> {
  static override description = 'Convert a metadata-format folder to source format, in the default package directory of sfdx-project.json.'
  static override optionsSchema: OptionSpecs = { src_dir: { type: 'string', default: 'src', description: 'The metadata-format folder. It stays as it is.' } }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    const { src_dir: name = 'src' } = this.options
    const [source, output] = [await this.folder(name), await sourcePath({}, this.ctx.projectDir)]
    if (overlap(source, output)) throw overlaps(name, relative(this.ctx.projectDir, output))
    const components = await convert(source, 'source', output)
    this.logger.info(`Converted ${components} component(s) into ${relative(this.ctx.projectDir, output)}.`)
    return { success: true, data: { components } }
  }
}

export class ConvertFromSourceFormat extends ProjectFiles<{ src_dir: string }> {
  static override description = 'Convert the default package directory of sfdx-project.json to metadata format, in another folder.'
  static override optionsSchema: OptionSpecs = {
    src_dir: { type: 'string', required: true, description: 'The folder to write. A metadata-format folder that is already there is replaced.' },
  }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    const { src_dir: name } = this.options
    const { projectDir } = this.ctx
    const { SfProject } = await import('@salesforce/core')
    const [source, output] = [await sourcePath({}, projectDir), resolve(projectDir, name)]
    const sources = (await SfProject.resolve(projectDir)).getUniquePackageDirectories().map(({ fullPath }) => fullPath)
    const kept = [...sources, resolve(projectDir, 'unpackaged')].find(folder => overlap(folder, output))
    if (kept) throw overlaps(name, relative(projectDir, kept))
    if (await exists(output) && !await exists(join(output, 'package.xml')) && (await readdir(output)).length) {
      throw new NimbaError('PATH_EXISTS', `${output} is not a metadata-format folder. Delete it, or name another src_dir.`)
    }
    // The old folder goes only after the conversion worked.
    return inTemporaryFolder(async converted => {
      const components = await toMetadataFormat(source, projectDir, converted, { replacements: false })
      await rm(output, { recursive: true, force: true })
      await cp(converted, output, { recursive: true })
      this.logger.info(`Converted ${components} component(s) into ${name}.`)
      return { success: true, data: { components } }
    })
  }
}

const overlaps = (name: string, source: string) => new NimbaError('PATH_OVERLAPS', `src_dir ${name} overlaps ${source}, which holds source of the project.`)

/** Whether two folders are the same, or one is inside the other. */
const overlap = (a: string, b: string) => [[a, b], [b, a]].some(([outer, inner]) => (inner! + sep).startsWith(resolve(outer!) + sep))
