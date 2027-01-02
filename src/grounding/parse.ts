import { DOMParser, type Element } from '@xmldom/xmldom'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'
import { References, type Evidence } from './evidence.js'
import { codeOnly, sourceReferences } from './references.js'
import { isTestClass } from './apex-bindings.js'
import { xmlReferences } from './xml-references.js'
import { visualforce } from './visualforce.js'
import { emailReferences } from './expressions.js'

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
  incomplete?: boolean
  inactive?: boolean
  testClass?: boolean
  lookup?: { parent: string; child?: string }
}

const children = new Map([
  ['fields', 'CustomField'], ['recordTypes', 'RecordType'], ['validationRules', 'ValidationRule'],
  ['fieldSets', 'FieldSet'], ['listViews', 'ListView'], ['webLinks', 'WebLink'],
])
const formats = new Map([
  ['classes/cls', 'ApexClass'], ['triggers/trigger', 'ApexTrigger'], ['flows/flow', 'Flow'],
  ['objects/object', 'CustomObject'], ['permissionsets/permissionset', 'PermissionSet'],
  ['permissionsetgroups/permissionsetgroup', 'PermissionSetGroup'], ['profiles/profile', 'Profile'],
  ['customPermissions/customPermission', 'CustomPermission'], ['layouts/layout', 'Layout'],
  ['flexipages/flexipage', 'FlexiPage'], ['tabs/tab', 'CustomTab'], ['applications/app', 'CustomApplication'],
  ['globalValueSets/globalValueSet', 'GlobalValueSet'], ['customMetadata/md', 'CustomMetadata'],
  ['pages/page', 'ApexPage'], ['components/component', 'ApexComponent'], ['reportTypes/reportType', 'ReportType'],
  ['quickActions/quickAction', 'QuickAction'], ['workflows/workflow', 'Workflow'],
  ['sharingRules/sharingRules', 'SharingRules'], ['assignmentRules/assignmentRules', 'AssignmentRules'],
  ['autoResponseRules/autoResponseRules', 'AutoResponseRules'], ['escalationRules/escalationRules', 'EscalationRules'],
  ['approvalProcesses/approvalProcess', 'ApprovalProcess'], ['queues/queue', 'Queue'], ['groups/group', 'Group'],
  ['roles/role', 'Role'], ['restrictionRules/rule', 'RestrictionRule'],
  ['mutingpermissionsets/mutingpermissionset', 'MutingPermissionSet'],
  ['labels/labels', 'CustomLabels'], ['matchingRules/matchingRule', 'MatchingRules'], ['duplicateRules/duplicateRule', 'DuplicateRule'],
  ...Array.from(children, ([key, type]): [string, string] => [key + '/' + key.slice(0, -1), type]),
])

function identify(path: string) {
  const template = /(?:^|\/)email\/((?:[\w-]+\/)*[\w-]+)\.email(-meta\.xml)?$/.exec(path)
  if (template) return { type: 'EmailTemplate', name: template[1]!, xml: !!template[2] }
  const bundle = /(?:^|\/)lwc\/(\w+)\/[\w-]+\.(js-meta\.xml|js|ts|html)$/.exec(path)
  if (bundle) return { type: 'LightningComponentBundle', name: bundle[1]!, xml: path.endsWith('.xml') }
  const analytics = /(?:^|\/)(reports|dashboards)\/((?:[\w-]+\/)*[\w-]+)\.(report|dashboard)(?:-meta\.xml)?$/.exec(path)
  if (analytics && analytics[1] === analytics[3] + 's') {
    return { type: analytics[3] === 'report' ? 'Report' : 'Dashboard', name: analytics[2]!, xml: true }
  }
  const leaf = /(?:^|\/)(\w+)\/([^/]+?)\.(\w+)(-meta\.xml)?$/.exec(path)
  if (!leaf) return
  const [, folder, base, extension, suffix] = leaf
  const parent = /(?:^|\/)objects\/(\w+)\//.exec(path)?.[1]
  const type = formats.get(folder + '/' + extension) ?? (parent === base && extension === 'object' ? 'CustomObject' : undefined)
  if (!type || !base || (children.has(folder!) && !parent)) return
  const name = children.has(folder!) ? parent + '.' + base : base
  const xml = !!suffix || !['ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent'].includes(type)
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
  const scoped = Array.from(children.values()).includes(type) ||
    ['Workflow', 'SharingRules', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'MatchingRules'].includes(type) ||
    (['ApprovalProcess', 'DuplicateRule', 'QuickAction'].includes(type) && name.includes('.'))
  const owner = scoped ? name.split('.')[0] : undefined
  refs.add(owner, 'contains', root.lineNumber ?? 1, 'CustomObject')
  xmlReferences(root, refs, owner, children)
  const label = value(root, 'label') ?? value(root, 'masterLabel')
  const description = value(root, 'description')
  const help = type === 'CustomField' && value(root, 'inlineHelpText')
  const dataType = type === 'CustomField' ? value(root, 'type') : undefined
  const parent = type === 'CustomField' && value(root, 'referenceTo')
  const child = parent && value(root, 'relationshipName')
  const lookup = parent && /^\w+$/.test(parent) && root.getElementsByTagName('referenceTo').length === 1
    ? { parent, ...child && /^\w+$/.test(child) && { child } } : undefined
  const inactive = type === 'ApexTrigger' && value(root, 'status') === 'Inactive'
  return { type, name, ...refs.result(name, type), ...inactive && { inactive }, ...label && { label }, ...description && { description },
    ...help && { help }, ...dataType && { dataType }, ...lookup && { lookup } }
}

export function parse(path: string, content: string): Component[] {
  const file = identify(path)
  if (!file || sensitiveSource(file.name)) return []
  const { type, name } = file
  if (!file.xml) {
    const refs = new References()
    if (type === 'ApexPage' || type === 'ApexComponent') visualforce(content, refs)
    else if (type === 'EmailTemplate') emailReferences(content, refs)
    else sourceReferences(content, refs, path)
    const testClass = type === 'ApexClass' && isTestClass(codeOnly(content))
    return [{ type, name, ...refs.result(name, type), ...testClass && { testClass } }]
  }
  const root = documentRoot(content, type)
  if (type === 'CustomLabels') {
    return Array.from(root.children).flatMap(child => {
      const local = value(child, 'fullName')
      if (child.localName !== 'labels' || !local || !/^\w+$/.test(local)) return []
      return [{ type: 'CustomLabel', name: local, references: [], evidence: [] }]
    })
  }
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
