import { copyFile, cp, glob, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { elementRemover } from '../metadata/element-remover.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { exists } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import { download, unpack } from '../packages/archive.js'
import type { NimbaContext } from './task.js'

/** A task that changes files in the project and needs no org. */
export abstract class ProjectFiles<Options> extends BaseTask<Options> {
  declare protected ctx: NimbaContext
  get taskName() { return this.constructor.name }

  protected async folder(path: string): Promise<string> {
    const folder = resolve(this.ctx.projectDir, path)
    if (!await exists(folder)) throw new NimbaError('PATH_NOT_FOUND', `There is no folder at ${folder}.`)
    return folder
  }
}

export const changedFiles = { changed: { type: 'integer' as const, description: 'How many files changed.' } }

/** Replace text in the files of a folder whose names match. Returns how many changed. */
export async function replaceInFiles(folder: string, matches: RegExp, change: (text: string) => string): Promise<number> {
  let changed = 0
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !matches.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    const bytes = await readFile(path)
    const text = bytes.toString('utf8')
    // A file that does not survive decoding is binary.
    if (!Buffer.from(text).equals(bytes)) continue
    const replaced = change(text)
    if (replaced === text) continue
    await writeFile(path, replaced)
    changed++
  }
  return changed
}

const wildcard = (patterns: string[]) => new RegExp(`^(?:${patterns.map(pattern =>
  pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')).join('|')})$`)

type FindReplaceOptions = { find: string; replace?: string; path: string; file_pattern?: List; env_replace?: boolean; max?: number }

abstract class ReplaceText extends ProjectFiles<FindReplaceOptions> {
  static override optionsSchema: OptionSpecs = {
    find: { type: 'string', required: true, minLength: 1, description: 'The text to find.' },
    replace: { type: 'string', default: '', description: 'The text to put in its place.' },
    path: { type: 'string', required: true, description: 'The folder to search, with its subfolders.' },
    file_pattern: { ...listOption('File names to change, with * and ? as wildcards.'), default: '*' },
    env_replace: { type: 'boolean', default: false, description: 'Read replace as the name of an environment variable that holds the text.' },
    max: { type: 'integer', minimum: 1, description: 'The most replacements to make in one file.' },
  }
  static override outputs = changedFiles

  /** What to look for. */
  protected abstract pattern(): string | RegExp
  /** What replaces one match, given the arguments that `String.replace` passes. `value` is the text of the option. */
  protected abstract replacement(value: string, match: unknown[]): string

  async execute(): Promise<TaskResult> {
    const { replace = '', path, file_pattern: names = '*', env_replace: fromEnvironment, max = Infinity } = this.options
    const value = fromEnvironment ? process.env[replace] : replace
    if (value === undefined) throw new NimbaError('MISSING_VARIABLE', `The environment variable ${replace} is not set.`)
    const pattern = this.pattern()
    const changed = await replaceInFiles(await this.folder(path), wildcard(toList(names)), text => {
      let count = 0
      return text.replaceAll(pattern, (...match) => count++ < max ? this.replacement(value, match) : match[0])
    })
    this.logger.info(`Changed ${changed} file(s).`)
    return { success: true, data: { changed } }
  }
}

export class FindReplace extends ReplaceText {
  static override description = 'Replace text in the files of a folder.'

  protected pattern() { return this.options.find }
  protected replacement(value: string) { return value }
}

export class FindReplaceRegex extends ReplaceText {
  static override description = 'Replace what a regular expression matches in the files of a folder.'
  static override optionsSchema: OptionSpecs = {
    ...super.optionsSchema,
    find: { type: 'string', required: true, minLength: 1, description: 'The regular expression to find.' },
    replace: { type: 'string', default: '', description: 'The text to put in its place. \\1 or \\g<name> stands for what a group matched.' },
  }

  protected pattern() {
    try {
      // CumulusCI's projects name a group the way Python does.
      return new RegExp(this.options.find.replaceAll('(?P<', '(?<'), 'g')
    } catch (error) {
      throw new NimbaError('INVALID_OPTIONS', `find is not a valid regular expression: ${(error as Error).message}`)
    }
  }

  protected replacement(value: string, match: unknown[]) {
    const named = match.at(-1)
    const groups = new Map(Object.entries({ ...match, ...typeof named === 'object' && named }))
    return value.replace(/\\(?:g<(\w+)>|(\d+))/g, (_, name?: string, number?: string) => String(groups.get(name ?? number ?? '') ?? ''))
  }
}

export class CopyFile extends ProjectFiles<{ src: string; dest: string }> {
  static override description = 'Copy a file of the project.'
  static override optionsSchema: OptionSpecs = {
    src: { type: 'string', required: true, description: 'The file to copy.' },
    dest: { type: 'string', required: true, description: 'The path of the copy. A file that is already there is replaced.' },
  }

  async execute(): Promise<TaskResult> {
    const { src, dest } = this.options
    await copyFile(resolve(this.ctx.projectDir, src), resolve(this.ctx.projectDir, dest))
    this.logger.info(`Copied ${src} to ${dest}.`)
    return { success: true }
  }
}

export class Delete extends ProjectFiles<{ path: List; chdir?: string }> {
  static override description = 'Delete files and folders of the project.'
  static override optionsSchema: OptionSpecs = {
    path: listOption('The files and folders to delete, with *, ? and ** as wildcards. A folder goes with everything in it.', true),
    chdir: { type: 'string', description: 'The folder that the paths start from. Defaults to the project folder.' },
  }
  static override outputs = { deleted: { type: 'array' as const, description: 'The paths that were deleted.' } }

  async execute(): Promise<TaskResult> {
    const cwd = resolve(this.ctx.projectDir, this.options.chdir ?? '.')
    const project = await realpath(this.ctx.projectDir)
    const targets = new Set<string>()
    for (const pattern of toList(this.options.path)) {
      const before = targets.size
      for await (const name of glob(pattern, { cwd })) if (name !== '.') targets.add(await inside(project, resolve(cwd, name)))
      if (targets.size === before) this.logger.info(`Nothing matches ${pattern}.`)
    }
    for (const target of targets) await rm(target, { recursive: true, force: true })
    const deleted = [...targets].map(target => relative(project, target))
    if (deleted.length) this.logger.info(`Deleted ${deleted.join(', ')}.`)
    return { success: true, data: { deleted } }
  }
}

/** The real path of a file or folder, which has to be in the project. A link counts as where it is, not as where it leads. */
async function inside(project: string, path: string): Promise<string> {
  const real = join(await realpath(dirname(path)), basename(path))
  if (!real.startsWith(project + sep)) throw new NimbaError('OUTSIDE_PROJECT', `${path} is not inside the project folder. Nothing was deleted.`)
  return real
}

export class DownloadZip extends ProjectFiles<{ url: string; dir: string; subfolder?: string }> {
  static override description = 'Download a zip file and unpack it into a folder.'
  static override optionsSchema: OptionSpecs = {
    url: { type: 'string', required: true, description: 'The address of the zip file.' },
    dir: { type: 'string', required: true, description: 'The folder to unpack into. Files with the same names are replaced.' },
    subfolder: { type: 'string', description: 'The only folder of the zip to unpack. Its contents go straight into dir.' },
  }

  async execute(): Promise<TaskResult> {
    const { url, dir, subfolder = '.' } = this.options
    const zip = await (await download(url)).arrayBuffer()
    await inTemporaryFolder(async temporary => {
      await unpack(zip, temporary)
      const source = join(temporary, subfolder)
      if (!await exists(source)) throw new NimbaError('PATH_NOT_FOUND', `The zip has no folder ${subfolder}.`)
      await cp(source, resolve(this.ctx.projectDir, dir), { recursive: true })
    })
    this.logger.info(`Unpacked ${url} into ${dir}.`)
    return { success: true }
  }
}

type RevertibleOptions = { path: string; revert_path: string }
const revertibleOptions: OptionSpecs = {
  path: { type: 'string', required: true, description: 'The folder that holds the package source.' },
  revert_path: { type: 'string', required: true, description: 'The folder that keeps the original source.' },
}

/** Change the package source where it is, after copying it to the folder that a revert reads. */
abstract class ChangeSrc extends ProjectFiles<RevertibleOptions> {
  static override optionsSchema = revertibleOptions
  static override outputs = changedFiles

  protected abstract readonly files: RegExp
  protected abstract change(text: string): string

  async execute(): Promise<TaskResult> {
    const path = await this.folder(this.options.path)
    const original = resolve(this.ctx.projectDir, this.options.revert_path)
    if (await exists(original)) throw new NimbaError('PATH_EXISTS', `${original} already exists. Revert or delete it first.`)
    await cp(path, original, { recursive: true })
    const changed = await replaceInFiles(path, this.files, text => this.change(text))
    this.logger.info(`Changed ${changed} file(s). The original source is in ${original}.`)
    return { success: true, data: { changed } }
  }
}

export class CreateManagedSrc extends ChangeSrc {
  static override description = 'Uncomment the Apex annotations after //cumulusci-managed, and keep a copy of the original source.'
  protected readonly files = /\.(cls|trigger)$/
  protected change(text: string) { return text.replaceAll('//cumulusci-managed', '') }
}

export class CreateUnmanagedEESrc extends ChangeSrc {
  static override description = 'Remove the object settings that an Enterprise Edition org refuses, and keep a copy of the original source.'
  protected readonly files = /\.object$/
  protected readonly change = elementRemover("//ns:availableFields|//ns:visibility[.='Protected']")
}

abstract class RevertSrc extends ProjectFiles<RevertibleOptions> {
  static override optionsSchema = revertibleOptions

  async execute(): Promise<TaskResult> {
    const original = await this.folder(this.options.revert_path)
    await cp(original, resolve(this.ctx.projectDir, this.options.path), { recursive: true })
    await rm(original, { recursive: true })
    return { success: true }
  }
}

export class RevertManagedSrc extends RevertSrc {
  static override description = 'Put back the source that create_managed_src changed.'
}

export class RevertUnmanagedEESrc extends RevertSrc {
  static override description = 'Put back the source that create_unmanaged_ee_src changed.'
}
