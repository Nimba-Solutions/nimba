import { readdir, readFile } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { exists } from './source.js'
import { nodes, readXml, texts, type XmlNode } from './xml.js'

type ObjectDetail = { label: string; description: string }
type FieldDetail = { object: string; name: string; label: string; type: string; picklist: string; help: string; description: string }
/** The objects and fields that one version of a package holds, by API name. */
export type PackageSchema = {
  objects: Map<string, ObjectDetail>
  fields: Map<string, FieldDetail>
  /** Objects whose fields must stay out of the dictionary. */
  hidden: Set<string>
}
/** A version of a package. The one without a number is the source that has no release yet. */
export type SchemaVersion = { number?: string; schema: PackageSchema }
export type DocumentedPackage = { name: string; versions: SchemaVersion[] }

export type SourceLayout = {
  /** The namespace of the package. */
  namespace?: string | null
  /** The folder with the source in metadata format. */
  directory: string
  /** The folder with source that is not in the package. */
  unpackaged: string
  /** Whether to keep objects that only the package itself can use. */
  includeProtected: boolean
}

/** Read the objects and fields from the source of a package. A folder in metadata format counts before the source format. */
export async function readSchema(projectDir: string, layout: SourceLayout): Promise<PackageSchema> {
  const reader = new SchemaReader(layout)
  const objects = join(projectDir, layout.directory, 'objects')
  if (await exists(objects)) {
    for (const file of (await readdir(objects)).filter(name => name.endsWith('.object')).sort()) reader.object(basename(file, '.object'), await readXmlFile(join(objects, file), 'CustomObject'))
  } else if (await exists(join(projectDir, 'sfdx-project.json'))) {
    const files = (await readdir(projectDir, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(file => {
      const folders = relative(projectDir, file).split(sep)
      return folders.includes('objects') && folders[0] !== layout.unpackaged
    }).sort()
    for (const file of files.filter(file => file.endsWith('.object-meta.xml'))) reader.object(basename(file, '.object-meta.xml'), await readXmlFile(file, 'CustomObject'))
    for (const file of files.filter(file => file.endsWith('.field-meta.xml'))) reader.field(basename(join(file, '..', '..')), await readXmlFile(file, 'CustomField'))
  }
  return reader.schema
}

const readXmlFile = async (file: string, root: string) => readXml(await readFile(file, 'utf8'), root)
const textOf = (node: XmlNode, tag: string) => texts(node, tag)[0] ?? ''
/** What a name ends in when the object has custom fields worth listing. */
const isDocumented = (object: string) => /__(c|mdt|e)$/.test(object) || !object.includes('__')

class SchemaReader {
  readonly schema: PackageSchema = { objects: new Map(), fields: new Map(), hidden: new Set() }
  private readonly prefix: string

  constructor(private readonly layout: SourceLayout) {
    this.prefix = layout.namespace ? `${layout.namespace}__` : ''
  }

  object(file: string, node: XmlNode) {
    const name = this.qualified(file)
    // Older API versions call it customSettingsVisibility.
    const visibility = textOf(node, 'customSettingsVisibility') || textOf(node, 'visibility')
    if (!isDocumented(name) || visibility && visibility !== 'Public' && !this.layout.includeProtected) {
      this.schema.hidden.add(name)
      return
    }
    // A package can add fields to an object of another package, which documents the object itself.
    if (name.startsWith(this.prefix)) this.schema.objects.set(name, { label: textOf(node, 'label') || name, description: textOf(node, 'description') })
    for (const field of nodes(node, 'fields')) this.field(file, field)
  }

  field(file: string, node: XmlNode) {
    const object = this.qualified(file)
    const fullName = textOf(node, 'fullName')
    if (!fullName.includes('__') || !isDocumented(object) || this.schema.hidden.has(object)) return
    const name = this.qualified(fullName)
    this.schema.fields.set(`${object}.${name}`, {
      object, name, label: textOf(node, 'label') || name, type: this.typeOf(node), picklist: picklistOf(node), help: textOf(node, 'inlineHelpText'), description: textOf(node, 'description'),
    })
  }

  private qualified(name: string) { return name.split('__').length === 2 ? this.prefix + name : name }

  private typeOf(field: XmlNode): string {
    const type = textOf(field, 'type')
    if (type === 'Lookup') return `Lookup to ${this.qualified(textOf(field, 'referenceTo'))}`
    if (type === 'MasterDetail') return `Master-Detail Relationship to ${this.qualified(textOf(field, 'referenceTo'))}`
    if (field.formula !== undefined) return type
    const [length, precision, scale] = [textOf(field, 'length'), textOf(field, 'precision'), textOf(field, 'scale')]
    if (['Text', 'LongTextArea'].includes(type) && length) return `${type} (${length})`
    return type === 'Number' && precision ? `${type} (${Number(precision) - Number(scale)}.${scale || 0})` : type
  }
}

/** The values of a picklist. API versions before 38.0 write them as picklistValues. */
function picklistOf(field: XmlNode): string {
  if (!['Picklist', 'MultiselectPicklist'].includes(textOf(field, 'type'))) return ''
  const [set] = nodes(field, 'valueSet')
  if (!set) return nodes(field, 'picklist').flatMap(list => nodes(list, 'picklistValues')).map(value => textOf(value, 'fullName')).join('; ')
  const global = textOf(set, 'valueSetName')
  if (global) return `Global Value Set ${global}`
  return nodes(set, 'valueSetDefinition').flatMap(list => nodes(list, 'value')).map(value => textOf(value, 'label') || textOf(value, 'fullName')).join('; ')
}

const byNumber = new Intl.Collator('en', { numeric: true })
const compareVersions = (a: SchemaVersion, b: SchemaVersion) =>
  a.number === undefined || b.number === undefined ? Number(a.number === undefined) - Number(b.number === undefined) : byNumber.compare(a.number, b.number)

/** One object or field in the versions that have it, from the newest to the oldest. */
type History<Detail> = { package: DocumentedPackage; version: SchemaVersion; detail: Detail }[]

function histories<Detail>(packages: readonly DocumentedPackage[], details: (schema: PackageSchema) => ReadonlyMap<string, Detail>): Map<string, History<Detail>> {
  const found = new Map<string, History<Detail>>()
  for (const owner of packages) {
    for (const version of owner.versions) for (const [name, detail] of details(version.schema)) found.set(name, [...found.get(name) ?? [], { package: owner, version, detail }])
  }
  for (const history of found.values()) history.sort((a, b) => compareVersions(b.version, a.version))
  return found
}

/** The rows of the two tables in a data dictionary: which version of a package brought, changed or removed each object and field. */
export function dictionaryTables(packages: readonly DocumentedPackage[]): { objects: string[][]; fields: string[][] } {
  const label = (owner: DocumentedPackage, version?: SchemaVersion) => version ? `${owner.name} ${version.number ?? 'Prerelease'}` : ''
  /** The first version, and the first one that no longer has it. */
  const lifetime = <Detail>(history: History<Detail>) => {
    const { package: owner, version: last } = history[0]!
    const first = history.at(-1)!
    const later = owner.versions.filter(version => compareVersions(version, last) > 0).sort(compareVersions)
    return { introduced: label(first.package, first.version), deleted: label(owner, later[0]) }
  }
  /** The version since which a detail has been the same, or nothing when it never changed. */
  const changed = (history: History<FieldDetail>, detail: 'picklist' | 'help') => {
    const before = history.findIndex(entry => entry.detail[detail] !== history[0]!.detail[detail])
    return before < 0 ? '' : label(history[before - 1]!.package, history[before - 1]!.version)
  }
  const objects = histories(packages, schema => schema.objects)
  const hidden = new Set(packages.flatMap(({ versions }) => versions.flatMap(({ schema }) => [...schema.hidden])))
  return {
    objects: [
      ['Object Label', 'Object API Name', 'Object Description', 'Version Introduced', 'Version Deleted'],
      ...[...objects].map(([name, history]) => {
        const { introduced, deleted } = lifetime(history)
        return [history[0]!.detail.label, name, history[0]!.detail.description, introduced, deleted]
      }),
    ],
    fields: [
      ['Object Label', 'Object API Name', 'Field Label', 'Field API Name', 'Type', 'Picklist Values', 'Help Text', 'Field Description',
        'Version Introduced', 'Version Picklist Values Last Changed', 'Version Help Text Last Changed', 'Version Deleted'],
      ...[...histories(packages, schema => schema.fields).values()].filter(history => !hidden.has(history[0]!.detail.object)).map(history => {
        const { object, name, label: fieldLabel, type, picklist, help, description } = history[0]!.detail
        const { introduced, deleted } = lifetime(history)
        return [objects.get(object)?.[0]!.detail.label ?? object, object, fieldLabel, name, type, picklist, help, description,
          introduced, changed(history, 'picklist'), changed(history, 'help'), deleted]
      }),
    ],
  }
}

export const csv = (rows: readonly string[][]) => rows.map(row => `${row.map(cell => `"${cell.replaceAll('"', '""')}"`).join(',')}\r\n`).join('')
