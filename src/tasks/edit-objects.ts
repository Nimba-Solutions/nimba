import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { child, insert, nodes, type XmlNode } from '../metadata/xml.js'
import { listOption } from '../options.js'
import { apiNames, EditMetadata, flag, nameList, editOptions } from './edit-metadata.js'

const member = z.string().regex(/^\w+\.\w+$/, 'Name it as Object__c.Name.')

const FieldSet = z.object({ field_set: member, fields: nameList.refine(fields => fields.length, 'Name at least one field.') })
type FieldSet = z.infer<typeof FieldSet>

export class AddFieldsToFieldSet extends EditMetadata<FieldSet> {
  static override description = 'Add fields to a field set. Fields the set already shows stay where they are.'
  static override optionsSchema: OptionSpecs = {
    field_set: { type: 'string', required: true, description: 'The field set to change, as Object__c.FieldSetName.' },
    fields: listOption('The fields to add. A field of a related record is written as Account.Name or Lookup__r.Field__c.', true),
    ...editOptions,
  }
  protected readonly type = 'CustomObject'
  protected readonly schema = FieldSet
  protected names({ field_set: name }: FieldSet) { return [name.split('.')[0]!] }

  protected change(object: XmlNode, _name: string, { field_set: name, fields }: FieldSet) {
    const set = child(object, 'fieldSets', 'fullName', name.split('.')[1]!)
    if (!set) throw new NimbaError('FIELD_SET_NOT_FOUND', `There is no field set ${name}.`)
    for (const field of fields) {
      if (child(set, 'availableFields', 'field', field)) set.availableFields = nodes(set, 'availableFields').filter(node => node.field !== field)
      if (!child(set, 'displayedFields', 'field', field)) insert(set, 'displayedFields', { field, isFieldManaged: 'false', isRequired: 'false' })
    }
  }
}

const HelpText = z.object({ fields: z.array(z.strictObject({ api_name: member, help_text: z.string() })).min(1), overwrite: flag.default(false) })
type HelpText = z.infer<typeof HelpText>

export class SetFieldHelpText extends EditMetadata<HelpText> {
  static override description = 'Set the help text of fields. A field that has other help text keeps it, unless overwrite is on.'
  static override optionsSchema: OptionSpecs = {
    fields: { type: 'array', required: true, description: 'The fields to change. Each needs api_name as Object__c.Field__c, and help_text.' },
    overwrite: { type: 'boolean', default: false, description: 'Replace help text that is different.' },
    ...editOptions,
  }
  protected readonly type = 'CustomObject'
  protected readonly schema = HelpText
  protected names({ fields }: HelpText) { return fields.map(field => field.api_name.split('.')[0]!) }

  protected change(object: XmlNode, name: string, { fields, overwrite }: HelpText) {
    for (const { api_name: fullName, help_text: text } of fields) {
      const [owner, fieldName = ''] = fullName.split('.')
      if (owner !== name) continue
      const field = child(object, 'fields', 'fullName', fieldName)
      if (!field) throw new NimbaError('FIELD_NOT_FOUND', `${name} has no field ${fieldName}.`)
      if (overwrite || !field.inlineHelpText) field.inlineHelpText = text
      else if (field.inlineHelpText !== text) this.logger.warn(`${fullName} keeps its help text. Set overwrite to replace it.`)
    }
  }
}

const settingNames = ['Activities', 'BulkApi', 'Feeds', 'History', 'Licensing', 'Reports', 'Search', 'Sharing', 'StreamingApi'] as const
const settings = nameList.pipe(z.array(z.enum(settingNames))).default([])
const Settings = z.object({ api_names: nameList, enable: settings, disable: settings })
  .refine(({ enable, disable }) => enable.length + disable.length, 'Set enable or disable.')
type Settings = z.infer<typeof Settings>

export class SetObjectSettings extends EditMetadata<Settings> {
  static override description = 'Turn settings of objects on or off, such as whether they appear in reports.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    enable: listOption(`The settings to turn on: ${settingNames.join(', ')}.`),
    disable: listOption('The settings to turn off, by the same names.'),
    ...editOptions,
  }
  protected readonly type = 'CustomObject'
  protected readonly schema = Settings
  protected names({ api_names }: Settings) { return api_names }

  protected change(object: XmlNode, _name: string, { enable, disable }: Settings) {
    for (const setting of enable) object[`enable${setting}`] = 'true'
    for (const setting of disable) object[`enable${setting}`] = 'false'
  }
}
