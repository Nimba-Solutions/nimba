import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import JSZip from 'jszip'
import { NimbaError } from '../errors.js'
import { exists } from './source.js'
import { nodes, readXml, texts, writeXml, type XmlNode } from './xml.js'

/** Remove the feature parameters from a metadata-format folder, because an unlocked package cannot hold them. */
export async function removeFeatureParameters(directory: string) {
  await rm(join(directory, 'featureParameters'), { recursive: true, force: true })
  await changeManifest(directory, types => types.filter(type => !/^FeatureParameter(Integer|Boolean|Date)$/.test(texts(type, 'name')[0] ?? '')))
}

/** Zip each folder inside `source`, and add it to a metadata-format folder as a static resource. Each has its `.resource-meta.xml` beside it. */
export async function addStaticResources(directory: string, source: string) {
  if (!await exists(source)) throw new NimbaError('PATH_NOT_FOUND', `There is no folder at ${source}.`)
  const names = (await readdir(source, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  if (!names.length) return
  const target = join(directory, 'staticresources')
  await mkdir(target, { recursive: true })
  for (const name of names) {
    const about = `${name}.resource-meta.xml`
    if (!await exists(join(source, about))) throw new NimbaError('PATH_NOT_FOUND', `The static resource ${name} needs the file ${join(source, about)}.`)
    await copyFile(join(source, about), join(target, about))
    await writeFile(join(target, `${name}.resource`), await zipFolder(join(source, name)))
  }
  await changeManifest(directory, types => {
    const listed = types.find(type => texts(type, 'name')[0] === 'StaticResource')
    const members = [...new Set([...listed ? texts(listed, 'members') : [], ...names])]
    return [...types.filter(type => type !== listed), { members, name: 'StaticResource' }]
  })
}

/** The same files always give the same bytes, so a build can tell that nothing changed. */
async function zipFolder(folder: string): Promise<Buffer> {
  const zip = new JSZip()
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  for (const file of files) zip.file(relative(folder, file).split(sep).join('/'), await readFile(file), { date: new Date('2000-01-01T00:00:00Z'), createFolders: false })
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

async function changeManifest(directory: string, change: (types: XmlNode[]) => XmlNode[]) {
  const file = join(directory, 'package.xml')
  const manifest = readXml(await readFile(file, 'utf8'), 'Package')
  await writeFile(file, writeXml('Package', { ...manifest, types: change(nodes(manifest, 'types')) }))
}
