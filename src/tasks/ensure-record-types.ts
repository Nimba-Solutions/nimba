import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { deployFiles } from '../metadata/deploy-files.js'
import { writeManifest, writeXml, type Members, type XmlNode } from '../metadata/xml.js'
import { quote } from '../salesforce/soql.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = {
  sobject: string; record_type_developer_name: string; record_type_label: string; record_type_description?: string; force_create?: boolean
}
type Describe = Awaited<ReturnType<OrgTask['org']['connection']['describe']>>

/** The field whose values a business process lists. A record type of these objects needs a business process. */
const processFields: Record<string, string> = { Case: 'Status', Lead: 'Status', Opportunity: 'StageName', Solution: 'Status' }

export class EnsureRecordTypes extends OrgTask<Options> {
  static override description = 'Create a record type for a standard object that has none, with the business process it needs.'
  static override optionsSchema: OptionSpecs = {
    sobject: { type: 'string', required: true, pattern: '^(?!.*__c$)\\w+$', description: 'The API name of a standard object.' },
    record_type_developer_name: { type: 'string', required: true, pattern: '^[A-Za-z]\\w*$', description: 'The API name of the record type to create.' },
    record_type_label: { type: 'string', required: true, minLength: 1, description: 'The label of the record type to create.' },
    record_type_description: { type: 'string', maxLength: 255, description: 'The description of the record type to create.' },
    force_create: { type: 'boolean', default: false, description: 'Create the record type even if the object has others.' },
  }
  static override outputs = { created: { type: 'boolean' as const, description: 'Whether the record type was created.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { sobject, record_type_developer_name: name, force_create: force = false } = this.options
    const existing = (await this.org.query<{ DeveloperName: string }>(`SELECT DeveloperName FROM RecordType WHERE SobjectType = ${quote(sobject)}`))
      .map(({ DeveloperName }) => DeveloperName)
    if (existing.length && (!force || existing.includes(name))) {
      this.logger.info(`${sobject} already has record types: ${existing.join(', ')}.`)
      return { success: true, data: { created: false } }
    }
    const process = businessProcess(await this.org.connection.describe(sobject), name)
    const members: Members = { ...process && { BusinessProcess: [`${sobject}.${name}`] }, RecordType: [`${sobject}.${name}`] }
    const object = writeXml('CustomObject', { ...process && { businessProcesses: process }, recordTypes: this.recordType(process !== undefined) })
    await deployFiles(this.org, [
      [`objects/${sobject}.object`, object], ['package.xml', writeManifest(members, this.org.connection.getApiVersion())],
    ], this.logger)
    this.logger.info(`Created the record type ${sobject}.${name}.`)
    return { success: true, data: { created: true } }
  }

  private recordType(hasProcess: boolean): XmlNode {
    const { record_type_developer_name: name, record_type_label: label, record_type_description: description } = this.options
    return { fullName: name, active: 'true', ...hasProcess && { businessProcess: name }, ...description && { description }, label }
  }
}

function businessProcess({ name: object, fields }: Describe, name: string): XmlNode | undefined {
  const field = processFields[object]
  if (!field) return undefined
  const value = fields.find(({ name }) => name === field)?.picklistValues?.find(({ active }) => active)?.value
  if (!value) throw new NimbaError('NO_PICKLIST_VALUE', `${object}.${field} has no active value for the business process to use.`)
  // Salesforce refuses a default value in the business process of an opportunity.
  return { fullName: name, isActive: 'true', values: { fullName: encodeURIComponent(value).replaceAll('%20', ' '), default: String(object !== 'Opportunity') } }
}
