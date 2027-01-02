import { DOMParser, type Element } from '@xmldom/xmldom'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'
import { formulaReferences, References, sourceReferences } from './references.js'

export type Component = {
  type: string
  name: string
  label?: string
  description?: string
  help?: string
  dataType?: string
  references: string[]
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
    const parser = new DOMParser({ onError: () => { throw invalid() } })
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

const names = new Set(['object', 'sobjectType', 'objectType', 'referenceTo', 'apexClass', 'flow', 'flowName',
  'permissionSets', 'customPermission', 'valueSetName', 'recordType', 'className', 'summaryForeignKey',
  'summarizedField', 'controllingField', 'layout', 'errorDisplayField', 'fieldItem'])

function xmlReferences(root: Element, refs: References, owner?: string) {
  const start = Array.from(root.children).find(e => e.localName === 'start')
  const record = start && value(start, 'object')
  const stack = [{ node: root, object: owner ?? record }]
  while (stack.length) {
    const current = stack.pop()!
    const object = value(current.node, 'object') ?? current.object
    for (const node of Array.from(current.node.children)) {
      const key = node.localName!
      if (current.node === root && root.localName === 'CustomObject' && children.has(key)) continue
      if (node.children.length) {
        stack.push({ node, object })
        continue
      }
      const text = node.textContent?.trim()
      if (!text) continue
      if (names.has(key)) refs.add(text)
      if (key === 'field' || key === 'customField') refs.add(object && !text.includes('.') ? object + '.' + text : text)
      if (key === 'actionName' && value(current.node, 'actionType') === 'apex') refs.add(text)
      if (key === 'formula' || key === 'expression' || key === 'errorConditionFormula') formulaReferences(text, refs, object)
      if (key === 'elementReference' || key === 'assignToReference') {
        const field = /^\$Record(?:__Prior)?\.(\w+)$/.exec(text)?.[1]
        if (field) refs.add(record ? record + '.' + field : field)
      }
    }
  }
}

function component(type: string, name: string, root: Element): Component {
  const refs = new References()
  const owner = name.includes('.') && type !== 'CustomMetadata' ? name.split('.')[0] : undefined
  refs.add(owner)
  xmlReferences(root, refs, owner)
  const label = value(root, 'label') ?? value(root, 'masterLabel')
  const description = value(root, 'description')
  const help = type === 'CustomField' && value(root, 'inlineHelpText')
  const dataType = type === 'CustomField' ? value(root, 'type') : undefined
  return { type, name, references: refs.list(name), ...label && { label }, ...description && { description },
    ...help && { help }, ...dataType && { dataType } }
}

export function parse(path: string, content: string): Component[] {
  const file = identify(path)
  if (!file || sensitiveSource(file.name)) return []
  const { type, name } = file
  if (!file.xml) {
    const refs = new References()
    sourceReferences(content, refs, path)
    return [{ type, name, references: refs.list(name) }]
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
