import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { injectNamespace, usesOf, type NamespaceOptions } from '../metadata/namespace.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { namespaceOptions } from './edit-metadata.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

type Definition = { Id: string; DeveloperName: string; NamespacePrefix: string | null }

/** The definitions each name stands for. A name such as ns__Name stands only for the one from that package. */
async function definitions<Row extends Definition>(org: Org, object: string, fields: string, names: string[]): Promise<Map<string, Row[]>> {
  const local = names.map(name => name.split('__').at(-1)!)
  const rows = await org.query<Row>(
    `SELECT Id, DeveloperName, NamespacePrefix${fields} FROM ${object} WHERE DeveloperName IN (${quoteAll([...new Set(local)])})`, { tooling: true })
  return new Map(names.map(name => [name, rows.filter(row => name === row.DeveloperName || name === `${row.NamespacePrefix}__${row.DeveloperName}`)]))
}

/** Change the Metadata field of a Tooling API record. */
async function updateMetadata(org: Org, object: string, id: string, metadata: object) {
  const result = await org.connection.tooling.sobject(object).update({ Id: id, Metadata: metadata })
  if (!result.success) throw new NimbaError('UPDATE_FAILED', result.errors.map(error => error.message).join(' '))
}

type FlowRow = Definition & { ActiveVersion: { VersionNumber: number } | null; LatestVersion: { VersionNumber: number } | null }

export class ActivateFlow extends OrgTask<{ developer_names: List; status?: boolean }> {
  static override description = 'Activate the latest version of flows, or deactivate them.'
  static override optionsSchema: OptionSpecs = {
    developer_names: listOption('The API names of the flows. A name that the org does not have is passed over.', true),
    status: { type: 'boolean', default: true, description: 'Activate the flows. False deactivates them.' },
  }
  static override outputs = { changed: { type: 'array' as const, description: 'The flows that changed.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  protected override validate() {
    if (!toList(this.options.developer_names).length) throw new NimbaError('INVALID_OPTIONS', 'Name at least one flow in developer_names.')
  }

  async execute(): Promise<TaskResult> {
    const { status: activate = true } = this.options
    const found = await definitions<FlowRow>(this.org, 'FlowDefinition', ', ActiveVersion.VersionNumber, LatestVersion.VersionNumber', toList(this.options.developer_names))
    const changed: string[] = []
    for (const [name, flows] of found) {
      if (!flows.length) this.logger.warn(`The org has no flow ${name}.`)
      for (const { Id: id, ActiveVersion: active, LatestVersion: latest } of flows) {
        const version = activate ? latest?.VersionNumber ?? 0 : 0
        if (version === (active?.VersionNumber ?? 0)) continue
        await updateMetadata(this.org, 'FlowDefinition', id, { activeVersionNumber: version })
        this.logger.info(activate ? `Activated version ${version} of ${name}.` : `Deactivated ${name}.`)
        changed.push(name)
      }
    }
    return { success: true, data: { changed } }
  }
}

export class EnablePrediction extends OrgTask<NamespaceOptions & { api_names: List }> {
  static override description = 'Enable Einstein Prediction Builder predictions.'
  static override optionsSchema: OptionSpecs = { api_names: listOption('The API names of the predictions.', true), ...namespaceOptions }
  static override outputs = { changed: { type: 'array' as const, description: 'The predictions that changed.' } }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { api_names, ...namespace } = this.options
    const inject = injectNamespace(await usesOf(this.org, namespace))
    const found = await definitions(this.org, 'MLPredictionDefinition', '', toList(api_names).map(name => inject('', name).content))
    const missing = [...found].flatMap(([name, rows]) => rows.length ? [] : [name])
    if (missing.length) throw new NimbaError('PREDICTION_NOT_FOUND', `The org has no prediction ${missing.join(', ')}.`)
    const changed: string[] = []
    for (const [name, rows] of found) {
      for (const { Id: id } of rows) {
        // Salesforce returns this field only for one record at a time.
        const [row] = await this.org.query<{ Metadata: { status?: string } }>(`SELECT Metadata FROM MLPredictionDefinition WHERE Id = ${quote(id)}`, { tooling: true })
        const metadata = row!.Metadata
        if (metadata.status === 'Enabled') continue
        await updateMetadata(this.org, 'MLPredictionDefinition', id, { ...metadata, status: 'Enabled' })
        this.logger.info(`Enabled ${name}.`)
        changed.push(name)
      }
    }
    return { success: true, data: { changed } }
  }
}
