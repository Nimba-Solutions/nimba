import { XMLBuilder, XMLParser } from 'fast-xml-parser'
import { NimbaError } from '../errors.js'

/** An element of a metadata file. Repeated children are a list, and text stays text. */
export type XmlNode = { [tag: string]: XmlValue | undefined }
export type XmlValue = string | XmlNode | XmlValue[]

const format = { ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#text' }
const parser = new XMLParser({ ...format, parseTagValue: false, parseAttributeValue: false, ignoreDeclaration: true })
const builder = new XMLBuilder({ ...format, format: true, indentBy: '    ', suppressBooleanAttributes: false })
const metadata = 'http://soap.sforce.com/2006/04/metadata'

const isNode = (value: unknown): value is XmlNode => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The root element of a metadata file. */
export function readXml(text: string, root: string): XmlNode {
  const parsed: unknown = parser.parse(text)
  const node = isNode(parsed) ? parsed[root] : undefined
  if (node === '') return {}
  if (!isNode(node)) throw new NimbaError('INVALID_METADATA', `This file does not hold a ${root}.`)
  return node
}

export const writeXml = (root: string, node: XmlNode): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build({ [root]: { ...node, '@xmlns': metadata } })}`

/** The child elements with this tag, whether the file has none, one or many. */
export const nodes = (parent: XmlNode, tag: string): XmlNode[] => [parent[tag] ?? []].flat().filter(isNode)
export const texts = (parent: XmlNode, tag: string): string[] => [parent[tag] ?? []].flat().filter(value => typeof value === 'string')

/** Add a child element after the others with its tag, or before one of them. */
export function insert(parent: XmlNode, tag: string, child: XmlNode, before?: XmlNode): void {
  const children = nodes(parent, tag)
  const at = before ? children.indexOf(before) : -1
  parent[tag] = at < 0 ? [...children, child] : children.toSpliced(at, 0, child)
}

/** The child element that `key` identifies, such as the fieldPermissions of one field. */
export const child = (parent: XmlNode, tag: string, key: string, value: string): XmlNode | undefined =>
  nodes(parent, tag).find(node => node[key] === value)

/** Salesforce returns some names partly URL-encoded, such as that of a layout with parentheses. */
export function decodeName(name: string): string {
  try { return decodeURIComponent(name) } catch { return name }
}

/** Component names by metadata type, as package.xml lists them. */
export type Members = Record<string, string[]>

export const readManifest = (text: string): Members =>
  Object.fromEntries(nodes(readXml(text, 'Package'), 'types').map(type => [texts(type, 'name')[0] ?? '', texts(type, 'members')]))

/** `about` holds the elements that name a package and its install classes. */
export const writeManifest = (members: Members, version: string, about: XmlNode = {}): string => writeXml('Package', {
  ...about, types: Object.entries(members).map(([name, names]) => ({ members: [...names].sort(), name })), version,
})
