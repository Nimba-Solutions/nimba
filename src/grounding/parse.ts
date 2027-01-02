import { DOMParser, type Element } from '@xmldom/xmldom'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'
import { References, type Evidence } from './evidence.js'
import { sourceReferences } from './references.js'
import { xmlReferences } from './xml-references.js'

export type { Evidence }

export type Component = {
  type: string
  name: string
  label?: string
  description?: string
  help?: string
  dataType?: string
  references: string[]
  evidence?: Evidence[]
}

const formats = new Map([
  ['classes/cls', 'ApexClass'], ['triggers/trigger', 'ApexTrigger'], ['flows/flow', 'Flow'],
  ['objects/object', 'CustomObject'], ['permissionsets/permissionset', 'PermissionSet'],
  ['permissionsetgroups/permissionsetgroup', 'PermissionSetGroup'], ['profiles/profile', 'Profile'],
  ['customPermissions/customPermission', 'CustomPermission'], ['layouts/layout', 'Layout'],
  ['flexipages/flexipage', 'FlexiPage'], ['tabs/tab', 'CustomTab'], ['applications/app', 'CustomApplication'],
  ['globalValueSets/globalValueSet', 'GlobalValueSet'], ['customMetadata/md', 'CustomMetadata'],
  ['fields/field', 'CustomField'], ['recordTypes/recordType', 'RecordType'],
  ['validationRules/validationRule', 'ValidationRule'], ['fieldSets/fieldSet', 'FieldSet'],
])
const children = new Map([
  ['fields', 'CustomField'], ['recordTypes', 'RecordType'], ['validationRules', 'ValidationRule'], ['fieldSets', 'FieldSet'],
])

function identify(path: string) {
  const bundle = /(?:^|\/)lwc\/(\w+)\/[\w-]+\.(js-meta\.xml|js|ts|html)$/.exec(path)
  if (bundle) return { type: 'LightningComponentBundle', name: bundle[1]!, xml: path.endsWith('.xml') }
  const leaf = /(?:^|\/)(\w+)\/([^/]+?)\.(\w+)(-meta\.xml)?$/.exec(path)
  if (!leaf) return
  const [, folder, base, extension, suffix] = leaf
  const parent = /(?:^|\/)objects\/(\w+)\//.exec(path)?.[1]
  const type = formats.get(folder + '/' + extension) ?? (parent === base && extension === 'object' ? 'CustomObject' : undefined)
  if (!type || !base || (children.has(folder!) && !parent)) return
  const name = children.has(folder!) ? parent + '.' + base : base
  const xml = !!suffix || (type !== 'ApexClass' && type !== 'ApexTrigger')
  return { type, name, xml }
}

export function supported(path: string): boolean {
  return !!identify(path)
}

function invalid() {
  return new NimbaError('METADATA_XML', 'Check the Salesforce metadata XML and component type.')
}

function documentRoot(content: string, type: string) {
  try {
    if (/<!DOCTYPE/i.test(content)) throw invalid()
    const parser = new DOMParser({ locator: true, onError: () => { throw invalid() } })
    const root = parser.parseFromString(content, 'text/xml').documentElement
    if (root?.localName !== type) throw invalid()
    return root
  } catch { throw invalid() }
}

function value(node: Element, key: string) {
  const child = Array.from(node.children).find(e => e.localName === key)
  if (!child || child.children.length) return
  const text = child.textContent?.trim()
  return text && !sensitiveSource(text) ? text : undefined
}

function component(type: string, name: string, root: Element): Component {
  const refs = new References()
  const owner = Array.from(children.values()).includes(type) ? name.split('.')[0] : undefined
  refs.add(owner, 'contains', root.lineNumber ?? 1, 'CustomObject')
  xmlReferences(root, refs, owner, children)
  const label = value(root, 'label') ?? value(root, 'masterLabel')
  const description = value(root, 'description')
  const help = type === 'CustomField' && value(root, 'inlineHelpText')
  const dataType = type === 'CustomField' ? value(root, 'type') : undefined
  return { type, name, ...refs.result(name), ...label && { label }, ...description && { description },
    ...help && { help }, ...dataType && { dataType } }
}

export function parse(path: string, content: string): Component[] {
  const file = identify(path)
  if (!file || sensitiveSource(file.name)) return []
  const { type, name } = file
  if (!file.xml) {
    const refs = new References()
    sourceReferences(content, refs, path)
    return [{ type, name, ...refs.result(name) }]
  }
  const root = documentRoot(content, type)
  const result = [component(type, name, root)]
  if (type === 'CustomObject') {
    for (const child of Array.from(root.children)) {
      const nested = children.get(child.localName!)
      if (!nested) continue
      const local = value(child, 'fullName')
      if (!local || !/^\w+$/.test(local)) throw invalid()
      result.push(component(nested, name + '.' + local, child))
    }
  }
  return result
}
