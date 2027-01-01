import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import yaml from 'js-yaml'
import { defaultExtraction, mappingOf, readExtraction, selectObjects } from '../datasets/extraction.js'
import { datasetFile } from '../datasets/files.js'
import { readLoadRules } from '../datasets/load-rules.js'
import { toMapping } from '../datasets/mapping.js'
import { isRequired } from '../datasets/org-schema.js'
import { exists } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import { captureRecords, datasetOf, withoutLooseLookups } from './extract-dataset.js'
import { OrgTask } from './task.js'

export class CaptureSampleData extends OrgTask<{ dataset?: string; extraction_definition?: string; loading_rules?: List }> {
  static override description = 'Capture records from the org as a named dataset that load_sample_data can load.'
  static override optionsSchema: OptionSpecs = {
    dataset: { type: 'string', default: 'default', description: 'The name of the dataset, which becomes a folder inside datasets. One with the name of an org is loaded into that org.' },
    extraction_definition: { type: 'string', description: 'A file that says what to capture. It replaces the .extract.yml file of the dataset, which otherwise counts. Without either, everything is captured.' },
    loading_rules: listOption('Files that say how to load the objects. Defaults to the .load.yml file of the dataset, if there is one.'),
  }
  static override outputs = { captured: { type: 'object' as const, description: 'How many records each step of the mapping captured.' } }

  async execute(): Promise<TaskResult> {
    const { dataset = 'default', extraction_definition } = this.options
    const file = (kind: Parameters<typeof datasetFile>[1]) => resolve(this.ctx.projectDir, datasetFile(dataset, kind))
    const [definition, ownRules, mappingPath] = [file('extract.yml'), file('load.yml'), file('mapping.yml')]
    await mkdir(dirname(definition), { recursive: true })
    const given = extraction_definition && resolve(this.ctx.projectDir, extraction_definition)
    if (!given && !await exists(definition)) await writeFile(definition, defaultExtraction)
    const extraction = readExtraction(given || definition)
    const named = toList(this.options.loading_rules).map(path => resolve(this.ctx.projectDir, path))
    const rules = readLoadRules(named.length ? named : await exists(ownRules) ? [ownRules] : [])

    const selected = await selectObjects(this.org, extraction, this.logger)
    const steps = mappingOf(selected, rules, this.logger)
    const filters = new Map(selected.map(({ object, where }) => [object, where]))
    // The dates stay as they are in the org. The anchor date counts from here when the dataset is loaded.
    const capture = Object.fromEntries(Object.entries(steps).map(([name, { anchor_date: _, ...step }]) => [name, { ...step, soql_filter: filters.get(step.sf_object) || undefined }]))
    const required = new Set(selected.flatMap(({ object, fields }) => fields.filter(isRequired).map(({ name }) => `${object}.${name}`)))
    const records = withoutLooseLookups(await captureRecords(this.org, toMapping(capture, mappingPath), this.logger), (object, field) => required.has(`${object}.${field}`), this.logger)
    const { script, captured } = await datasetOf(this.org, records)

    if (given && given !== definition) await copyFile(given, definition)
    await writeFile(file('dataset.sql'), script)
    await writeFile(mappingPath, about + yaml.dump(steps, { lineWidth: -1, noRefs: true }))
    this.logger.info(`Captured the dataset ${dataset} in ${dirname(definition)}.`)
    return { success: true, data: { captured } }
  }
}

const about = `# capture_sample_data writes this file again each time it captures the dataset.
# To change how the records load, write a .load.yml file beside it, and capture again.
`
