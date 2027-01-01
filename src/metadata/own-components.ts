import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { injectNamespace, type NamespaceUse } from './namespace.js'
import { componentsIn, isPackageable } from './package-xml.js'
import { readXml, texts, type Members } from './xml.js'

/** Files that stand for all of one kind in the org. Deleting one would delete more than the folder holds, so only its parts count. */
const containers = new Set(['AssignmentRules', 'AutoResponseRules', 'CustomLabels', 'EscalationRules', 'ManagedTopics', 'MatchingRules', 'SharingRules', 'Workflow'])
/** Salesforce refuses to delete these through the API. */
const permanent = new Set(['BusinessProcess', 'CustomObjectTranslation', 'RecordType', 'Settings', 'StandardValueSet', 'StandardValueSetTranslation'])
/** Salesforce puts these in an org for its sites. */
const provided = new Set([
  ...['AnswersHome', 'BandwidthExceeded', 'Exception', 'FileNotFound', 'ForgotPassword', 'ForgotPasswordConfirm', 'InMaintenance', 'SiteLogin', 'SiteRegister',
    'SiteRegisterConfirm', 'SiteTemplate', 'StdExceptionTemplate', 'Unauthorized'].map(page => `ApexPage ${page}`),
  ...['SiteFooter', 'SiteHeader', 'SiteLogin', 'SitePoweredBy'].map(component => `ApexComponent ${component}`),
  ...['ForgotPasswordController', 'SiteLoginController', 'SiteRegisterController'].map(name => `ApexClass ${name}`),
  'CustomApplication Force_com', 'Layout Global-Global Layout', 'StaticResource SiteSamples',
])

/**
 * The components that a metadata-format folder adds to the org, apart from the ones it only changes. `uses` fills the namespace
 * tokens in their names. Without it the folder is the package itself, so the tokens stay, and a name with one is the package's own.
 */
export async function ownComponents(directory: string, uses?: NamespaceUse): Promise<{ own: Members; kept: string[] }> {
  const own: Members = {}
  const kept: string[] = []
  for (const [type, names] of await componentsIn(directory)) {
    if (containers.has(type)) continue
    for (const token of names) {
      const text = token.replaceAll('___NAMESPACE___', '%%%NAMESPACE%%%').replaceAll('___NAMESPACED_ORG___', '%%%NAMESPACED_ORG%%%')
      const name = uses ? injectNamespace(uses)('', text).content : text
      if (await isOwn(directory, type, token, !uses)) (own[type] ??= []).push(name)
      else kept.push(`${type} ${name}`)
    }
  }
  return { own, kept }
}

async function isOwn(directory: string, type: string, name: string, isPackage: boolean): Promise<boolean> {
  if (permanent.has(type) || provided.has(`${type} ${name}`)) return false
  const last = name.slice(type === 'Layout' ? name.indexOf('-') + 1 : Math.max(name.lastIndexOf('.'), name.lastIndexOf('/')) + 1)
  // Only a component of the package has the package's namespace in its own name.
  if (!isPackage && /^(%%%|___)NAMESPACE\1/.test(last) || last.startsWith('standard__')) return false
  if (type === 'CustomField') return last.includes('__')
  // A file with only some parts of an object, or a standard profile, changes what the org has.
  if (type === 'CustomObject') return isPackageable(name) && texts(await read(directory, 'objects', `${name}.object`, type), 'label').length > 0
  if (type === 'Profile') return texts(await read(directory, 'profiles', `${name}.profile`, type), 'custom')[0] === 'true'
  return true
}

const read = async (directory: string, folder: string, file: string, type: string) => readXml(await readFile(join(directory, folder, file), 'utf8'), type)
