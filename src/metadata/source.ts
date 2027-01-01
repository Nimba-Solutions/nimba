import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from './metadata-api.js'

/** A change to one text file. `name` is its path inside the package, with forward slashes. */
export type FileChange = (name: string, content: string) => { name: string; content: string }

export const exists = (path: string) => stat(path).then(() => true, () => false)

/** The folder a task works on: its `path` option, or the project's default package directory. */
export async function sourcePath(options: { path?: string }, projectDir: string): Promise<string> {
  if (options.path !== undefined) return resolve(projectDir, options.path)
  // This part of the library loads in less than half the time of the whole.
  const { SfProject } = await import('@salesforce/core/project')
  try {
    return (await SfProject.resolve(projectDir)).getDefaultPackage().fullPath
  } catch (error) {
    throw new NimbaError('NO_PACKAGE_DIRECTORY', 'Set the path option, or name a package directory in sfdx-project.json.', { cause: error })
  }
}

/** What a release needs to handle the task's folder as the project does. */
export async function sourceFiles(options: { path?: string }, projectDir: string): Promise<string[]> {
  const ignore = await exists(join(projectDir, '.forceignore')) ? ['.forceignore'] : []
  return [relative(projectDir, await sourcePath(options, projectDir)), ...ignore]
}

/** Copy a source-format or metadata-format folder into a temporary metadata-format package, use it, and delete it. */
export async function withPackage<T>(path: string, projectDir: string, use: (directory: string) => Promise<T>): Promise<T> {
  if (!await exists(path)) throw new NimbaError('PATH_NOT_FOUND', `There is no folder at ${path}.`)
  return inTemporaryFolder(async directory => {
    if (await exists(join(path, 'package.xml'))) await cp(path, directory, { recursive: true, filter: file => isDeployable(relative(path, file).split(sep)) })
    else {
      await toMetadataFormat(path, projectDir, directory, { replacements: true })
      const lwc = join(directory, 'lwc')
      if (await exists(lwc)) await cleanLwc(lwc, ['lwc'])
    }
    if (await isEmpty(directory)) throw nothingIn(path)
    return use(directory)
  })
}

/** Salesforce refuses the tests and the editor settings that a project keeps beside its Lightning web components. */
function isDeployable([folder, bundle, ...rest]: string[]): boolean {
  if (folder !== 'lwc' || bundle === undefined) return true
  return !/^\.|^__|\.json$/.test(bundle) && !rest.some(part => /^(\.|__)/.test(part))
}

async function cleanLwc(directory: string, parts: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const next = [...parts, entry.name]
    if (!isDeployable(next)) await rm(path, { recursive: true })
    else if (entry.isDirectory()) await cleanLwc(path, next)
  }
}

const nothingIn = (path: string) => new NimbaError('NOTHING_TO_DEPLOY', `${path} holds no Salesforce components.`)

/** Write a source-format folder as a metadata-format one. `replacements` fills in the ones in sfdx-project.json, which only a deployment wants. */
export async function toMetadataFormat(path: string, projectDir: string, outputDirectory: string, { replacements }: { replacements: boolean }): Promise<number> {
  let version: unknown
  if (await exists(join(projectDir, 'sfdx-project.json'))) {
    const { SfProject } = await import('@salesforce/core/project')
    version = (await SfProject.resolve(projectDir)).getSfProjectJson().get('sourceApiVersion')
  }
  const count = await convert(path, 'metadata', outputDirectory, { replacements, ...typeof version === 'string' && { version } })
  if (!count) throw nothingIn(path)
  return count
}

/** Write the components of a folder in a format, in another folder. Returns how many there are. */
export async function convert(
  path: string, format: 'source' | 'metadata', outputDirectory: string, { version, replacements = false }: { version?: string; replacements?: boolean } = {},
): Promise<number> {
  const { ComponentSet, MetadataConverter } = await import('@salesforce/source-deploy-retrieve')
  const components = ComponentSet.fromSource(path)
  if (version) components.sourceApiVersion = version
  // The library reads this for a conversion to a folder. It always applies replacements to a zip.
  const previous = process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT
  try {
    process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT = String(replacements)
    if (components.size) await new MetadataConverter().convert(components, format, { type: 'directory', outputDirectory, genUniqueDir: false })
    return components.size
  } finally {
    if (previous === undefined) delete process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT
    else process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT = previous
  }
}

/** A package may only delete, in which case package.xml names nothing. */
async function isEmpty(directory: string): Promise<boolean> {
  const manifests = (await readdir(directory)).filter(name => /^(package|destructiveChanges(Pre|Post)?)\.xml$/.test(name))
  const texts = await Promise.all(manifests.map(name => readFile(join(directory, name), 'utf8')))
  return !texts.some(text => text.includes('<members>'))
}

/** Apply changes, in order, to every file in a package. A file that is not UTF-8 text can be renamed but keeps its bytes. */
export async function changeFiles(directory: string, changes: readonly FileChange[]) {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const bytes = await readFile(path)
    const text = decode(bytes)
    const original = { name: relative(directory, path).replaceAll(sep, '/'), content: text ?? '' }
    const changed = changes.reduce((file, change) => change(file.name, file.content), original)
    const target = join(directory, changed.name)
    if (target === path && changed.content === original.content) continue
    if (target !== path) await rm(path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text === undefined ? bytes : changed.content)
  }
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}
