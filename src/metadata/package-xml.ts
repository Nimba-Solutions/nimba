import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RegistryAccess, SourceComponent } from '@salesforce/source-deploy-retrieve'
import { NimbaError } from '../errors.js'
import { elementRemover } from './element-remover.js'
import { exists } from './source.js'
import { nodes, readManifest, readXml, texts, writeManifest, type Members, type XmlNode } from './xml.js'

/** Component names by metadata type, without repeats. */
export type ComponentNames = Map<string, Set<string>>
export const namesOf = (members: Members): ComponentNames => new Map(Object.entries(members).map(([type, names]) => [type, new Set(names)]))

/** Add the components in a metadata-format folder. Fields and other parts of an object count by themselves, because the org lists them so. */
export async function componentsIn(directory: string, names: ComponentNames = new Map()): Promise<ComponentNames> {
  const { ComponentSet, RegistryAccess } = await import('@salesforce/source-deploy-retrieve')
  const registry = new RegistryAccess()
  const add = (type: string, name: string) => names.set(type, (names.get(type) ?? new Set()).add(name))
  for (const component of ComponentSet.fromSource(directory).getSourceComponents()) {
    add(manifestType(component, registry), component.fullName)
    for (const part of await partsOf(component)) add(part.type, part.fullName)
  }
  return names
}

/** The type that package.xml lists a component under. A folder of reports counts as a Report. */
const manifestType = ({ type }: SourceComponent, registry: RegistryAccess): string =>
  type.folderContentType ? registry.getTypeByName(type.folderContentType).name : type.name

/** One field, list view, label or other part of a file. The child element `key` of `tag` holds its `name`. */
type Part = { type: string; fullName: string; tag: string; key: string; name: string }

async function partsOf({ type, fullName, xml }: SourceComponent): Promise<Part[]> {
  const parts = Object.values(type.children?.types ?? {})
  if (!xml || !parts.length) return []
  const parent = readXml(await readFile(xml, 'utf8'), type.name)
  return parts.flatMap(part => {
    const [tag, key] = [part.xmlElementName ?? part.directoryName, part.uniqueIdElement ?? 'fullName']
    return nodes(parent, tag).flatMap(node => texts(node, key))
      .map(name => ({ type: part.name, fullName: part.ignoreParentName ? name : `${fullName}.${name}`, tag, key, name }))
  })
}

/**
 * Remove the components of a metadata-format folder that `listed` does not name, and return them. A file goes only when
 * nothing in it is listed. The file of a standard object, or of another package's object, always stays.
 */
export async function removeUnlisted(directory: string, listed: ComponentNames): Promise<string[]> {
  const { ComponentSet, RegistryAccess } = await import('@salesforce/source-deploy-retrieve')
  const registry = new RegistryAccess()
  const removed: string[] = []
  const isListed = (type: string, name: string) => {
    const names = listed.get(type)
    return names !== undefined && (names.has('*') || names.has(inContent(name)))
  }
  for (const component of ComponentSet.fromSource(directory).getSourceComponents().toArray()) {
    const [type, parts] = [manifestType(component, registry), await partsOf(component)]
    const unlisted = parts.filter(part => !isListed(part.type, part.fullName))
    const stays = isListed(type, component.fullName) || unlisted.length < parts.length || type === 'CustomObject' && !isPackageable(component.fullName)
    removed.push(...unlisted.map(part => `${part.type} ${part.fullName}`))
    if (!stays) {
      removed.push(`${type} ${component.fullName}`)
      for (const path of [component.content, component.xml]) if (path) await rm(path, { recursive: true, force: true })
    } else if (component.xml && unlisted.length) {
      const remove = elementRemover(unlisted.map(({ tag, key, name }) => `/*/ns:${tag}[ns:${key}="${name}"]`).join('|'))
      await writeFile(component.xml, remove(await readFile(component.xml, 'utf8')))
    }
  }
  return removed
}

/** A package as `project.package` in nimba.yml describes it. */
export type PackageSettings = Partial<Record<'name' | 'name_managed' | 'install_class' | 'uninstall_class', string | null>>

/** A package cannot own a standard object, or an object of another package. */
export const isPackageable = (object: string) => object === '*' || object.replace(/(%%%|___)NAMESPACE(D_ORG)?\1/, '').split('__').length === 2

/** File names and package.xml write the namespace token differently. */
const inContent = (name: string) => name.replaceAll('___NAMESPACE___', '%%%NAMESPACE%%%')

/** What a package can hold. `kept` are listed anyway. */
export function packageable(names: ComponentNames, kept: readonly string[] = []): Members {
  return Object.fromEntries([...names].map(([type, found]) => [type, [...found]
    .filter(name => type !== 'CustomObject' || isPackageable(name) || kept.includes(name)).map(inContent)] as const).filter(([, found]) => found.length))
}

/** The elements that make Salesforce deploy into a package of the org, which it creates if it does not exist. */
export function packageElements({ name, name_managed, install_class, uninstall_class }: PackageSettings): XmlNode {
  const fullName = name_managed ?? name
  if (!fullName) throw new NimbaError('INVALID_OPTIONS', 'The package has no name. Set project.package.name in nimba.yml.')
  return {
    fullName: encodeURIComponent(fullName).replaceAll('%20', ' '),
    ...install_class && { postInstallClass: install_class }, ...uninstall_class && { uninstallClass: uninstall_class },
  }
}

/** Add everything a metadata-format folder holds to its package.xml. With `elements` that name a package, it lists only what that package can hold. */
export async function completeManifest(directory: string, defaultVersion: string, elements?: XmlNode) {
  const file = join(directory, 'package.xml')
  const text = await exists(file) ? await readFile(file, 'utf8') : '<Package/>'
  const { types: _, version = defaultVersion, ...others } = readXml(text, 'Package')
  const listed = readManifest(text)
  const names = packageable(await componentsIn(directory, namesOf(listed)), elements ? [] : listed.CustomObject)
  await writeFile(file, writeManifest(names, String(version), { ...others, ...elements }))
}
