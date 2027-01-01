import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { child, insert, nodes, readManifest, type Members, type XmlNode } from '../metadata/xml.js'
import { listOption } from '../options.js'
import { quoteAll } from '../salesforce/soql.js'
import { apiNames, EditMetadata, flag, nameList, editOptions } from './edit-metadata.js'
import type { Installable } from './installable.js'

const Permissions = z.object({
  api_names: nameList,
  field_permissions: z.array(z.strictObject({ field: z.string(), readable: flag.default(true), editable: flag.default(true) })).default([]),
  class_accesses: z.array(z.strictObject({ apexClass: z.string(), enabled: flag.default(true) })).default([]),
})
type Permissions = z.infer<typeof Permissions>

export class AddPermissionSetPermissions extends EditMetadata<Permissions> {
  static override description = 'Set field permissions and Apex class access in permission sets.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    field_permissions: { type: 'array', description: 'Field permissions to set. Each needs field, and may set readable and editable.' },
    class_accesses: { type: 'array', description: 'Class access to set. Each needs apexClass, and may set enabled.' },
    ...editOptions,
  }
  protected readonly type = 'PermissionSet'
  protected readonly schema = Permissions
  protected names({ api_names }: Permissions) { return api_names }

  protected change(set: XmlNode, _name: string, { field_permissions: fields, class_accesses: classes }: Permissions) {
    for (const { field, readable, editable } of fields) {
      upsert(set, 'fieldPermissions', 'field', field, { editable: String(editable), readable: String(readable) })
    }
    for (const { apexClass, enabled } of classes) upsert(set, 'classAccesses', 'apexClass', apexClass, { enabled: String(enabled) })
  }
}

function upsert(parent: XmlNode, tag: string, key: string, value: string, settings: XmlNode) {
  const existing = child(parent, tag, key, value)
  if (existing) Object.assign(existing, settings)
  else insert(parent, tag, { [key]: value, ...settings })
}

const description = z.string().optional()
const Ranges = z.object({
  api_names: nameList,
  ranges: z.array(z.union([
    z.strictObject({ description, start_address: z.union([z.ipv4(), z.ipv6()]), end_address: z.union([z.ipv4(), z.ipv6()]) }),
    z.strictObject({ description, network: z.union([z.cidrv4(), z.cidrv6()]) }),
  ], 'Each range needs start_address and end_address, or network as in 10.0.0.0/8.')).min(1),
  replace: flag.default(false),
})
type Ranges = z.infer<typeof Ranges>

export class AddIPRanges extends EditMetadata<Ranges> {
  static override description = 'Add login IP ranges to profiles. Ranges a profile already has are not added again.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    ranges: { type: 'array', required: true, description: 'The ranges to add. Each needs start_address and end_address, or network as in 10.0.0.0/8, and may set description.' },
    replace: { type: 'boolean', default: false, description: 'Remove the ranges that the profiles have now.' },
    ...editOptions,
  }
  protected readonly type = 'Profile'
  protected readonly schema = Ranges
  protected names({ api_names }: Ranges) { return api_names }

  protected change(profile: XmlNode, _name: string, { ranges, replace }: Ranges) {
    if (replace) delete profile.loginIpRanges
    for (const range of ranges) {
      const [startAddress, endAddress] = ('network' in range ? hostsOf(range.network) : [range.start_address, range.end_address]).map(sameForm)
      const has = nodes(profile, 'loginIpRanges').some(node => sameForm(String(node.startAddress)) === startAddress && sameForm(String(node.endAddress)) === endAddress)
      if (!has) insert(profile, 'loginIpRanges', { ...range.description && { description: range.description }, endAddress, startAddress })
    }
  }
}

/** One IPv6 address can be written in several ways. A URL always writes it in the same one. */
const sameForm = (address: string) => address.includes(':') ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address

/** The first and last address for a host in a network such as 10.0.0.0/8, which leaves out the network and broadcast addresses. */
function hostsOf(network: string): [string, string] {
  const [address = '', prefix] = network.split('/')
  const [width, groupBits, separator, radix] = address.includes(':') ? [128, 16, ':', 16] as const : [32, 8, '.', 10] as const
  const [head = [], tail] = sameForm(address).split('::').map(part => part.split(separator).filter(Boolean))
  const zeros = tail ? Array<string>(width / groupBits - head.length - tail.length).fill('0') : []
  const value = [...head, ...zeros, ...tail ?? []].reduce((sum, group) => sum << BigInt(groupBits) | BigInt(parseInt(group, radix)), 0n)
  const size = 1n << BigInt(width - Number(prefix))
  if (value % size) throw new NimbaError('INVALID_OPTIONS', `${network} is not a network, because its address has bits after the first ${prefix}.`)
  const text = (number: bigint) => Array.from({ length: width / groupBits }, (_, index) =>
    (number >> BigInt(width - groupBits * (index + 1)) & (1n << BigInt(groupBits)) - 1n).toString(radix)).join(separator)
  // A network of one or two addresses has no others to leave out.
  const edge = size > 2n ? 1n : 0n
  return [text(value + edge), text(value + size - 1n - edge)]
}

const sharing = z.enum(['ControlledByParent', 'ControlledByCampaign', 'ControlledByLeadOrContact', 'FullAccess', 'ReadWriteTransfer', 'ReadWrite', 'Read', 'Private'])
const Defaults = z.object({
  org_wide_defaults: z.array(z.strictObject({ api_name: z.string(), internal_sharing_model: sharing.optional(), external_sharing_model: sharing.optional() })
    .refine(row => row.internal_sharing_model ?? row.external_sharing_model, 'Set internal_sharing_model or external_sharing_model.')).min(1),
  timeout: z.number().default(600),
})
type Defaults = z.infer<typeof Defaults>
type Entity = { QualifiedApiName: string; InternalSharingModel: string; ExternalSharingModel: string }

export class SetOrgWideDefaults extends EditMetadata<Defaults> {
  static override description = 'Set organization-wide defaults, and wait until Salesforce has applied them.'
  static override optionsSchema: OptionSpecs = {
    org_wide_defaults: { type: 'array', required: true, description: 'The defaults to set. Each needs api_name, and internal_sharing_model, external_sharing_model or both.' },
    timeout: { type: 'number', default: 600, description: 'Seconds to wait for Salesforce to recalculate sharing.' },
    ...editOptions,
  }
  protected readonly type = 'CustomObject'
  protected readonly schema = Defaults
  protected names({ org_wide_defaults: rows }: Defaults) { return rows.map(row => row.api_name) }

  protected change(object: XmlNode, name: string, { org_wide_defaults: rows }: Defaults) {
    const row = rows.find(({ api_name }) => api_name === name)
    if (row?.external_sharing_model) object.externalSharingModel = row.external_sharing_model
    if (row?.internal_sharing_model) object.sharingModel = row.internal_sharing_model
  }

  protected override async deployed({ org_wide_defaults: rows, timeout }: Defaults) {
    // Queries use the full name of an object in a namespaced org, and metadata does not.
    const qualified = (name: string) => this.org.namespace && name.split('__').length === 2 ? `${this.org.namespace}__${name}` : name
    const deadline = Date.now() + timeout * 1000
    for (;;) {
      const entities = await this.org.query<Entity>('SELECT QualifiedApiName, InternalSharingModel, ExternalSharingModel FROM EntityDefinition'
        + ` WHERE QualifiedApiName IN (${quoteAll(rows.map(row => qualified(row.api_name)))})`)
      const waiting = rows.filter(({ api_name: name, internal_sharing_model: internal, external_sharing_model: external }) => {
        const entity = entities.find(({ QualifiedApiName }) => QualifiedApiName === qualified(name))
        return !entity || internal && entity.InternalSharingModel !== internal || external && entity.ExternalSharingModel !== external
      })
      if (!waiting.length) return
      if (Date.now() >= deadline) throw new NimbaError('SHARING_NOT_APPLIED', `Salesforce has not applied the defaults of ${waiting.map(row => row.api_name).join(', ')} after ${timeout} seconds.`)
      await sleep(5000, undefined, { signal: this.ctx.signal })
    }
  }
}

const Access = z.object({
  api_names: nameList.default([]),
  profile_name: z.string().optional(),
  package_xml: z.string().optional(),
  include_packaged_objects: flag.optional(),
  record_types: z.array(z.strictObject({
    record_type: z.string(), visible: flag.default(true), default: flag.optional(), person_account_default: flag.optional(), page_layout: z.string().optional(),
  })).default([]),
})
type Access = z.infer<typeof Access>

export class ProfileGrantAllAccess extends EditMetadata<Access> {
  static override description = 'Give profiles access to every custom app, tab, field, class and page.'
  static override optionsSchema: OptionSpecs = {
    api_names: listOption('The profiles to change, along with the ones in package_xml. Defaults to Admin when neither names one.'),
    profile_name: { type: 'string', description: 'One more profile to change. api_names does the same for any number of profiles.' },
    package_xml: { type: 'string', description: 'A package.xml that lists the components to give access to. Defaults to all custom ones.' },
    include_packaged_objects: { type: 'boolean', description: 'Include the objects of installed packages. Defaults to true without package_xml.' },
    record_types: { type: 'array', description: 'Record types to assign. Each needs record_type as Object.Name, and may set visible, default, person_account_default and page_layout. One is visible and not a default unless it says otherwise.' },
    ...editOptions,
  }
  static override installable: Installable = { files: async ({ package_xml: file }) => typeof file === 'string' ? [file] : [], repeatable: true, kind: 'metadata' }
  protected readonly type = 'Profile'
  protected readonly schema = Access

  protected async names({ api_names: names, profile_name: name, package_xml: file }: Access) {
    const all = [...names, ...name ? [name] : [], ...file ? (await this.manifest(file)).Profile ?? [] : []]
    return all.length ? all : ['Admin']
  }

  private async manifest(file: string): Promise<Members> {
    return readManifest(await this.fill(await readFile(resolve(this.ctx.projectDir, file), 'utf8')))
  }

  /** CumulusCI has its own tokens for this task, in the record types and in package_xml. */
  protected override fill(text: string) {
    return super.fill(text.replaceAll('{managed}', '%%%NAMESPACE%%%').replaceAll('{namespaced_org}', '%%%NAMESPACED_ORG%%%'))
  }

  protected override async related({ package_xml: file, include_packaged_objects: packaged = !file, record_types: recordTypes }: Access): Promise<Members> {
    const objects = packaged ? await this.org.query<{ DeveloperName: string; NamespacePrefix: string }>(
      "SELECT DeveloperName, NamespacePrefix FROM CustomObject WHERE ManageableState != 'unmanaged'", { tooling: true }) : []
    const { CustomObject: listed = [], ...others } = file ? await this.manifest(file) : {
      ...Object.fromEntries(['ApexClass', 'ApexPage', 'CustomApplication', 'CustomTab'].map(type => [type, ['*']])),
      CustomObject: ['*', 'Account', 'Campaign', 'CampaignMember', 'Contact', 'Lead', 'Opportunity'],
    }
    return {
      ...others,
      CustomObject: [...new Set([
        ...listed, ...objects.map(row => `${row.NamespacePrefix}__${row.DeveloperName}__c`), ...recordTypes.map(row => objectOf(row.record_type)),
      ])],
    }
  }

  protected change(profile: XmlNode, name: string, { record_types: recordTypes }: Access) {
    for (const node of nodes(profile, 'applicationVisibilities')) node.visible = 'true'
    for (const tag of ['classAccesses', 'pageAccesses']) for (const node of nodes(profile, tag)) node.enabled = 'true'
    for (const node of nodes(profile, 'fieldPermissions')) Object.assign(node, { editable: 'true', readable: 'true' })
    for (const node of nodes(profile, 'tabVisibilities')) if (node.visibility === 'Hidden') node.visibility = 'DefaultOn'
    // An object has one default, so naming one replaces the default the profile had.
    for (const [tag, option] of [['default', 'default'], ['personAccountDefault', 'person_account_default']] as const) {
      const objects = new Set(recordTypes.filter(row => row[option] !== undefined).map(row => objectOf(row.record_type)))
      for (const node of nodes(profile, 'recordTypeVisibilities')) {
        if (node[tag] !== undefined && objects.has(objectOf(String(node.recordType)))) node[tag] = 'false'
      }
    }
    for (const row of recordTypes) assignRecordType(profile, name, row)
  }
}

const objectOf = (recordType: string) => recordType.split('.')[0]!

function assignRecordType(profile: XmlNode, name: string, row: Access['record_types'][number]) {
  const recordType = child(profile, 'recordTypeVisibilities', 'recordType', row.record_type)
  if (!recordType) throw new NimbaError('RECORD_TYPE_NOT_FOUND', `The profile ${name} has no record type ${row.record_type}.`)
  Object.assign(recordType, { visible: String(row.visible), default: String(row.default ?? false) })
  // Only an org with person accounts has this element.
  if (recordType.personAccountDefault !== undefined) recordType.personAccountDefault = String(row.person_account_default ?? false)
  if (row.page_layout) {
    const assigned = child(profile, 'layoutAssignments', 'recordType', row.record_type)
    if (assigned) assigned.layout = row.page_layout
    else insert(profile, 'layoutAssignments', { layout: row.page_layout, recordType: row.record_type })
  }
}
