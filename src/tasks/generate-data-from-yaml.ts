import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { listOption, pairsOption, type List, type Pairs } from '../options.js'
import { makeRecords } from './run-snowfakery.js'
import type { NimbaContext } from './task.js'

type Options = {
  generator_yaml: string; database_url?: string; vars?: Pairs; plugin_options?: Pairs; generate_mapping_file?: string; loading_rules?: List
  num_records?: number; num_records_tablename?: string; continuation_file?: string; generate_continuation_file?: string; working_directory?: string; mapping?: string
}

export class GenerateDataFromYaml extends BaseTask<Options> {
  declare protected ctx: NimbaContext
  static override description = 'Make records with a Snowfakery recipe, and write them to a database.'
  static override optionsSchema: OptionSpecs = {
    generator_yaml: { type: 'string', required: true, description: 'The Snowfakery recipe.' },
    database_url: { type: 'string', default: 'sqlite:///generated_data.db', description: 'The database to write to, as sqlite:///path/to/file.db.' },
    vars: pairsOption('Values for the options of the recipe, as YAML or as text such as "weight:10,color:purple".'),
    plugin_options: pairsOption('Values for the options of the plugins that the recipe uses, written the same way.'),
    generate_mapping_file: { type: 'string', description: 'A file to write a mapping to, for load_dataset.' },
    loading_rules: listOption('Files that say how to load the objects, for the mapping.'),
    num_records: { type: 'integer', minimum: 1, description: 'Repeat the recipe until it has made this many records of num_records_tablename.' },
    num_records_tablename: { type: 'string', description: 'The object that num_records counts.' },
    continuation_file: { type: 'string', description: 'A file from an earlier run, to go on from where that run stopped.' },
    generate_continuation_file: { type: 'string', description: 'A file to write for a later run to go on from.' },
    working_directory: { type: 'string', description: 'A folder that keeps the continuation file between runs, as continuation.yml.' },
    mapping: { type: 'string', description: 'Has no effect, as in CumulusCI, because the recipe says what the records look like. It is here for projects that set it.' },
  }
  static override outputs = { database_url: { type: 'string' as const, description: 'The database with the records.' } }
  get taskName() { return 'GenerateDataFromYaml' }

  async execute(): Promise<TaskResult> {
    const { generator_yaml, database_url = 'sqlite:///generated_data.db', num_records, num_records_tablename, working_directory: folder, mapping } = this.options
    if ((num_records === undefined) !== (num_records_tablename === undefined)) throw new NimbaError('INVALID_OPTIONS', 'Use num_records and num_records_tablename together.')
    if (mapping) this.logger.warn(`The recipe says what the records look like, so nothing reads ${mapping}. To write a mapping, set generate_mapping_file.`)
    if (folder) await mkdir(resolve(this.ctx.projectDir, folder), { recursive: true })
    await makeRecords(this.ctx, {
      recipe: generator_yaml, recipeOptions: this.options.vars, pluginOptions: this.options.plugin_options, loadingRules: this.options.loading_rules,
      databaseUrl: database_url, mappingFile: this.options.generate_mapping_file, folder,
      continuationFile: this.options.continuation_file, nextContinuationFile: this.options.generate_continuation_file,
      target: num_records_tablename ? ['--target-number', String(num_records), num_records_tablename] : [],
    })
    return { success: true, data: { database_url } }
  }
}
