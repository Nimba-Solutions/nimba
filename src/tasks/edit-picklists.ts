import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { child, decodeName, insert, nodes, texts, type XmlNode } from '../metadata/xml.js'
import { listOption } from '../options.js'
import { apiNames, EditMetadata, flag, nameList, editOptions } from './edit-metadata.js'

const text = z.union([z.string(), z.number(), z.boolean()]).transform(String)
const StandardValues = z.object({ api_names: nameList, entries: z.array(z.record(z.string(), text)).min(1) })
/** What Salesforce needs to know about a value of these sets, besides its name and label. */
const extraKeys: Record<string, string[]> = {
  OpportunityStage: ['closed', 'won', 'forecastCategory', 'probability'], CaseStatus: ['closed'], LeadStatus: ['converted'],
}

export class AddValueSetEntries extends EditMetadata<z.infer<typeof StandardValues>> {
  static override description = 'Add values to standard value sets, such as OpportunityStage. Values that exist stay as they are.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    entries: { type: 'array', required: true, description: 'The values to add. Each needs fullName and label. OpportunityStage also needs closed, won, forecastCategory and probability, CaseStatus needs closed, and LeadStatus needs converted.' },
    ...editOptions,
  }
  protected readonly type = 'StandardValueSet'
  protected readonly schema = StandardValues
  protected names({ api_names }: z.infer<typeof StandardValues>) { return api_names }

  protected change(set: XmlNode, name: string, { entries }: z.infer<typeof StandardValues>) {
    for (const { fullName = '', label = '', default: _, ...rest } of entries) {
      const missing = Object.entries({ fullName, label }).filter(([, value]) => !value).map(([key]) => key)
        .concat((extraKeys[name] ?? []).filter(key => !(key in rest)))
      if (missing.length) throw new NimbaError('INVALID_OPTIONS', `A value for ${name} needs ${missing.join(', ')}.`)
      if (!child(set, 'standardValue', 'fullName', fullName)) insert(set, 'standardValue', { fullName, default: 'false', label, ...rest })
    }
  }
}

const Entry = z.strictObject({ fullName: text, label: text.optional(), default: flag.default(false), add_before: text.optional() })
const Picklists = z.object({
  picklists: nameList.refine(names => names.every(name => /^\w+\.\w+__c$/.test(name)), 'Name each custom picklist as Object.Field__c.'),
  entries: z.array(Entry).min(1).refine(entries => entries.filter(entry => entry.default).length < 2, 'Only one value can be the default.'),
  record_types: nameList.default([]),
})
type Picklists = z.infer<typeof Picklists>

export class AddPicklistEntries extends EditMetadata<Picklists> {
  static override description = 'Add values to custom picklist fields. Values that exist keep their labels.'
  static override optionsSchema: OptionSpecs = {
    picklists: listOption('The fields to change, as Object__c.Field__c.', true),
    entries: { type: 'array', required: true, description: 'The values to add. Each needs fullName, and may set label, default and add_before.' },
    record_types: listOption('Record types that offer the new values. * means all of them.'),
    ...editOptions,
  }
  protected readonly type = 'CustomObject'
  protected readonly schema = Picklists
  protected names({ picklists }: Picklists) {
    if (Number(this.version()) < 38) throw new NimbaError('INVALID_OPTIONS', 'Set api_version to 38.0 or later. Earlier versions write picklist values another way.')
    return picklists.map(name => name.split('.')[0]!)
  }

  protected change(object: XmlNode, name: string, { picklists, entries, record_types: recordTypes }: Picklists) {
    for (const [owner, picklist = ''] of picklists.map(full => full.split('.'))) {
      if (owner !== name) continue
      const field = child(object, 'fields', 'fullName', picklist)
      if (!field) throw new NimbaError('FIELD_NOT_FOUND', `${name} has no field ${picklist}.`)
      const [values] = nodes(field, 'valueSet').flatMap(set => nodes(set, 'valueSetDefinition'))
      if (!values) throw new NimbaError('NOT_SUPPORTED', `${name}.${picklist} does not hold its own values. It may use a global value set.`)
      const targets = nodes(object, 'recordTypes').filter(type => recordTypes.includes('*') || recordTypes.some(wanted => type.fullName === wanted))
      for (const entry of entries) {
        addValue(values, 'value', entry, { label: entry.label ?? entry.fullName })
        for (const recordType of targets) {
          if (!child(recordType, 'picklistValues', 'picklist', picklist)) insert(recordType, 'picklistValues', { picklist })
          addValue(child(recordType, 'picklistValues', 'picklist', picklist)!, 'values', entry)
        }
      }
    }
  }
}

function addValue(parent: XmlNode, tag: string, { fullName, default: isDefault, add_before: before }: z.infer<typeof Entry>, extra: XmlNode = {}) {
  const find = (name: string) => nodes(parent, tag).find(node => texts(node, 'fullName').some(found => found === name || decodeName(found) === name))
  if (!find(fullName)) insert(parent, tag, { fullName, default: 'false', ...extra }, before === undefined ? undefined : find(before))
  if (isDefault) for (const node of nodes(parent, tag)) node.default = String(node === find(fullName))
}
