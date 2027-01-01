import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { datasetFile } from '../datasets/files.js'
import { NimbaError } from '../errors.js'
import { exists } from '../metadata/source.js'
import { LoadDataset, loadOptions, type LoadOptions } from './load-dataset.js'
import { generateAndLoad } from './snowfakery.js'
import { OrgTask } from './task.js'

export class LoadSampleData extends OrgTask<LoadOptions & { dataset?: string }> {
  static override description = 'Load the dataset or recipe named after the org, or else the default one. A project without them has nothing to load.'
  static override optionsSchema: OptionSpecs = {
    dataset: { type: 'string', description: 'The dataset to load, a folder inside datasets.' },
    ...loadOptions,
  }
  static override outputs = LoadDataset.outputs

  async execute(): Promise<TaskResult> {
    const { dataset: _, ...options } = this.options
    const name = await this.dataset()
    if (!name) {
      this.logger.info('The project has no sample data for this org.', { summary: 'No dataset' })
      return { success: true, data: { writes: [] } }
    }
    if (this.ctx.background) throw new NimbaError('FOREGROUND_REQUIRED', 'Run sample data loads in the foreground.')
    const [sql, recipe] = [datasetFile(name, 'dataset.sql'), datasetFile(name, 'recipe.yml')]
    if (await this.has(sql)) return new LoadDataset(this.ctx, { ...options, mapping: datasetFile(name, 'mapping.yml'), sql_path: sql }).run()
    if (await this.has(recipe)) return generateAndLoad({ ...this.ctx, org: this.org }, recipe, options)
    throw new NimbaError('DATASET_NOT_FOUND', `There is no ${sql} or ${recipe}.`)
  }

  private has(path: string) { return exists(join(this.ctx.projectDir, path)) }

  private async dataset(): Promise<string | undefined> {
    const { dataset } = this.options
    if (dataset) {
      if (await this.has(join('datasets', dataset))) return dataset
      throw new NimbaError('DATASET_NOT_FOUND', `There is no folder datasets/${dataset}.`)
    }
    const { orgName } = this.ctx
    const files = orgName ? [datasetFile(orgName, 'dataset.sql'), datasetFile(orgName, 'recipe.yml')] : []
    for (const file of files) if (await this.has(file)) return orgName
    return await this.has(join('datasets', 'default')) ? 'default' : undefined
  }
}
