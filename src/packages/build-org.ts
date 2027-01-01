import { readdir, readFile, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { ScratchShape } from '../salesforce/scratch-definition.js'

/** What the org that builds a package version has. */
export type BuildOrg = {
  descriptor: ScratchShape
  /** The settings to deploy there, as a metadata-format package. */
  settings?: ReadonlyMap<string, Uint8Array>
}

/** The parts of a definition that Salesforce takes for a build. */
const described = ['country', 'edition', 'language', 'features', 'snapshot', 'release', 'sourceOrg']

/** The build org that a scratch org definition describes. */
export async function buildOrg(shape: ScratchShape, apiVersion: string): Promise<BuildOrg> {
  const descriptor = Object.fromEntries(described.flatMap(key => shape[key] === undefined ? [] : [[key, shape[key]]]))
  if (!shape.settings && !shape.objectSettings) return { descriptor }
  return { descriptor, settings: await settingsPackage(shape, apiVersion) }
}

/** The `settings` and `objectSettings` of a scratch org definition as a metadata-format package, by file path. */
export async function settingsPackage(shape: ScratchShape, apiVersion: string): Promise<Map<string, Uint8Array>> {
  // Node does not find this name in the library, except on the default export.
  const { default: core } = await import('@salesforce/core')
  const generator = new core.ScratchOrgSettingsGenerator({ asDirectory: true, capitalizeRecordTypes: true })
  await generator.extract(shape as Parameters<typeof generator.extract>[0])
  await generator.createDeploy()
  await generator.createDeployPackageContents(apiVersion)
  const written = generator.getDestinationPath()!
  try {
    return await readFiles(join(written, generator.getShapeDirName()))
  } finally {
    await rm(written, { recursive: true, force: true })
  }
}

/** Every file in a folder, by path with forward slashes. */
export async function readFiles(directory: string): Promise<Map<string, Uint8Array>> {
  const entries = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  return new Map(await Promise.all(entries.map(async ({ parentPath, name }) => {
    const path = join(parentPath, name)
    return [relative(directory, path).replaceAll(sep, '/'), await readFile(path)] as const
  })))
}
