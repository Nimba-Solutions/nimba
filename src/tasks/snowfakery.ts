import { mkdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { OptionSpec, OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { dropRecordTables, recordTables, sqliteFile } from '../datasets/dataset.js'
import { checkMapping } from '../datasets/load-plan.js'
import { readMapping } from '../datasets/mapping.js'
import { namespaceFor } from '../datasets/org-names.js'
import { orgSchema } from '../datasets/org-schema.js'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { exists } from '../metadata/source.js'
import { pairsOption, listOption, toList, type Pairs, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { LoadDataset, loadOptions, type LoadOptions } from './load-dataset.js'
import { makeRecords } from './run-snowfakery.js'
import { OrgTask, type NimbaContext } from './task.js'

/** How to make records with a recipe and load them. The files default to ones in the working folder. */
type RecipeLoad = LoadOptions & {
  recipe_options?: Pairs; loading_rules?: List; plugin_options?: Pairs; strict_mode?: boolean; validate_only?: boolean; working_directory?: string
  database_url?: string; mapping?: string; generate_mapping_file?: string; continuation_file?: string; generate_continuation_file?: string
}
const rulesOption = listOption('Files that say how to load the objects. Defaults to the .load.yml file with the name of the recipe, if there is one.')
const validateOption: OptionSpec = { type: 'boolean', default: false, description: 'Make one record, check the recipe and its mapping against the org, and load nothing. A problem fails the task.' }
const recipeOptions = pairsOption('Values for the options of the recipe, as YAML or as text such as "weight:10,color:purple".')
const outputs = {
  ...LoadDataset.outputs,
  validation_result: { type: 'object' as const, description: 'With validate_only, the errors that the check found.' },
}

/**
 * Make records with a recipe, and load them into the org. Each of `batches` tells Snowfakery when to stop. A batch goes on
 * from the one before, so a record that the recipe makes only once is made once, and later batches can point to it.
 */
export async function generateAndLoad(context: NimbaContext & { org: Org }, recipe: string, options: RecipeLoad, batches: readonly (readonly string[])[] = [[]]): Promise<TaskResult> {
  const { projectDir, logger } = context
  const { working_directory, validate_only, mapping: ownMapping, enable_rollback } = options
  if (enable_rollback && batches.length > 1) throw new NimbaError('INVALID_OPTIONS', 'enable_rollback cannot undo the batches before the one that fails. Load all the records in one batch.')
  const inProject = (path: string) => resolve(projectDir, path)
  const ownRules = join(dirname(recipe), basename(recipe).replace(/\..*$/, '.load.yml'))
  const named = toList(options.loading_rules)
  const loadingRules = named.length ? named : await exists(inProject(ownRules)) ? [ownRules] : []

  async function run(folder: string): Promise<TaskResult> {
    const mapping = inProject(ownMapping ?? options.generate_mapping_file ?? join(folder, 'mapping.yml'))
    const database_url = options.database_url ?? `sqlite:///${join(folder, 'data.db')}`
    const make = async (target: readonly string[], first: boolean) => {
      dropRecordTables(sqliteFile(database_url, projectDir))
      await makeRecords(context, {
        recipe, recipeOptions: options.recipe_options, pluginOptions: options.plugin_options, loadingRules, databaseUrl: database_url, target,
        mappingFile: ownMapping ? undefined : mapping, strict: options.strict_mode || validate_only,
        continuationFile: first ? options.continuation_file : undefined, nextContinuationFile: options.generate_continuation_file,
        // A check loads nothing, so no later run may go on from it.
        folder: !validate_only && (working_directory || batches.length > 1) ? folder : undefined,
      })
    }
    if (validate_only) {
      const object = batches[0]?.[0] === '--target-number' ? batches[0][2] : undefined
      await make(object ? ['--target-number', '1', object] : [], true)
      return validate(mapping)
    }
    const writes: unknown[] = []
    const emptyLookups: unknown[] = []
    for (const [index, target] of batches.entries()) {
      if (batches.length > 1) logger?.info(`Making batch ${index + 1} of ${batches.length}.`)
      await make(target, index === 0)
      const { bulk_mode, drop_missing_schema, ignore_row_errors, set_recently_viewed, namespace_inject, inject_namespaces } = options
      const result = await new LoadDataset(context, {
        mapping, database_url, reset_oids: false, bulk_mode, drop_missing_schema, ignore_row_errors, enable_rollback, set_recently_viewed, namespace_inject, inject_namespaces,
      }).run()
      writes.push(...result.data?.writes as unknown[] ?? [])
      emptyLookups.push(...result.data?.empty_lookups as unknown[] ?? [])
      if (!result.success || index === batches.length - 1) return { ...result, data: { ...result.data, writes, ...emptyLookups.length && { empty_lookups: emptyLookups } } }
    }
    return { success: true, data: { writes } }
  }

  async function validate(mapping: string): Promise<TaskResult> {
    const drop = options.drop_missing_schema ? (text: string) => logger?.warn(text) : undefined
    const errors = await checkMapping(context.org, readMapping(mapping), { namespace: namespaceFor(options), drop })
    const data = { validation_result: { errors } }
    if (errors.length) return { success: false, data, error: new NimbaError('INVALID_MAPPING', errors.join('\n')) }
    logger?.info(`The org can take the records of ${recipe}. Nothing was loaded.`)
    return { success: true, data }
  }

  if (!working_directory) return inTemporaryFolder(run)
  await mkdir(inProject(working_directory), { recursive: true })
  return run(inProject(working_directory))
}

type Count = string | number
const countOption = (description: string): OptionSpec => ({ type: ['string', 'integer'], description })
type SnowfakeryOptions = Omit<LoadOptions, 'set_recently_viewed'> & Pick<RecipeLoad, 'recipe_options' | 'loading_rules' | 'strict_mode' | 'validate_only' | 'working_directory'> & {
  recipe: string
  run_until_recipe_repeated?: Count; run_until_records_loaded?: string; run_until_records_in_org?: string; num_processes?: Count
}
const { set_recently_viewed: _, ...snowfakeryLoadOptions } = loadOptions

export class Snowfakery extends OrgTask<SnowfakeryOptions> {
  static override description = 'Make records with a Snowfakery recipe, and load them into the org.'
  static override optionsSchema: OptionSpecs = {
    recipe: { type: 'string', required: true, description: 'The Snowfakery recipe.' },
    recipe_options: recipeOptions,
    run_until_recipe_repeated: countOption('Run the recipe this many times.'),
    run_until_records_loaded: { type: 'string', description: 'Repeat the recipe until it has made this many records of an object, as in Account:500.' },
    run_until_records_in_org: { type: 'string', description: 'Repeat the recipe until the org has this many records of an object, as in Account:500.' },
    loading_rules: rulesOption,
    strict_mode: { type: 'boolean', default: false, description: 'Check the whole recipe before it makes a record. The mapping is always checked against the org before a load.' },
    validate_only: validateOption,
    working_directory: { type: 'string', description: 'A new folder to keep the records and the mapping in. Without it, they are deleted after the load.' },
    num_processes: countOption('Has no effect, because Nimba makes all the records in one process. It is here for projects that set it.'),
    ...snowfakeryLoadOptions,
  }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    const { recipe, enable_rollback, validate_only, working_directory, num_processes, run_until_recipe_repeated, run_until_records_loaded, run_until_records_in_org, ...options } = this.options
    if (enable_rollback && [run_until_recipe_repeated, run_until_records_loaded, run_until_records_in_org].some(value => value !== undefined)) {
      throw new NimbaError('INVALID_OPTIONS', 'Use enable_rollback without the run_until options.')
    }
    if (working_directory && await exists(resolve(this.ctx.projectDir, working_directory))) throw new NimbaError('FOLDER_EXISTS', `${working_directory} already exists. Name a new folder in working_directory.`)
    if (num_processes !== undefined && toCount(num_processes) > 1) this.logger.info('Nimba makes the records in one process, whatever num_processes says.')
    const target = await this.target(validate_only)
    if (target) return generateAndLoad({ ...this.ctx, org: this.org }, recipe, { ...options, enable_rollback, validate_only, working_directory, set_recently_viewed: false }, [target])
    this.logger.info(`The org already has the records that run_until_records_in_org asks for.`)
    return { success: true, data: { writes: [] } }
  }

  /** What tells Snowfakery when to stop, or undefined when there is nothing to do. A check always has something to do. */
  private async target(validating = false): Promise<string[] | undefined> {
    const { run_until_recipe_repeated: repeated, run_until_records_loaded: loaded, run_until_records_in_org: inOrg } = this.options
    if ([repeated, loaded, inOrg].filter(value => value !== undefined).length > 1) throw new NimbaError('INVALID_OPTIONS', 'Use only one of the run_until options.')
    if (repeated !== undefined) return ['--reps', String(toCount(repeated))]
    const [object, count] = toObjectCount(loaded ?? inOrg)
    if (!object) return []
    if (validating) return ['--target-number', '1', object]
    const missing = inOrg === undefined ? count : count - await this.countInOrg(object)
    return missing > 0 ? ['--target-number', String(missing), object] : undefined
  }

  private async countInOrg(name: string): Promise<number> {
    const object = (await orgSchema(this.org, namespaceFor(this.options))).findObject(name)
    if (!object) throw new NimbaError('OBJECT_NOT_FOUND', `The org has no object named ${name}.`)
    const [row] = await this.org.query<{ total: number }>(`SELECT COUNT(Id) total FROM ${object}`)
    return row!.total
  }
}

/** The class that makes the records in CumulusCI unless a project names one of its own. */
const recipeGenerator = 'cumulusci.tasks.bulkdata.generate_from_yaml.GenerateDataFromYaml'
type FromYamlOptions = Omit<RecipeLoad, 'recipe_options' | 'strict_mode'> & {
  generator_yaml: string; vars?: Pairs; num_records?: Count; num_records_tablename?: string; batch_size?: Count
  replace_database?: boolean; data_generation_task?: string; data_generation_options?: unknown
}

export class GenerateAndLoadFromYaml extends OrgTask<FromYamlOptions> {
  static override description = 'Make records with a Snowfakery recipe, and load them into the org. The snowfakery task does more.'
  static override optionsSchema: OptionSpecs = {
    generator_yaml: { type: 'string', required: true, description: 'The Snowfakery recipe.' },
    vars: recipeOptions,
    plugin_options: pairsOption('Values for the options of the plugins that the recipe uses, written the same way.'),
    num_records: countOption('Repeat the recipe until it has made this many records of num_records_tablename.'),
    num_records_tablename: { type: 'string', description: 'The object that num_records counts.' },
    batch_size: countOption('Make and load at most this many of the records that num_records counts at a time. Defaults to all of them.'),
    loading_rules: rulesOption,
    mapping: { type: 'string', description: 'The file that maps tables to objects. Defaults to one that Snowfakery makes from the recipe.' },
    generate_mapping_file: { type: 'string', description: 'Where to keep the mapping that Snowfakery makes.' },
    database_url: { type: 'string', description: 'A SQLite database to keep the records of the last batch in, as sqlite:///path/to/file.db.' },
    replace_database: { type: 'boolean', default: false, description: 'Allow the task to delete the records that database_url already has.' },
    working_directory: { type: 'string', description: 'A folder to keep the records and the mapping in. A later run with the same folder goes on from this one.' },
    continuation_file: { type: 'string', description: 'A file from an earlier run, to go on from where that run stopped.' },
    generate_continuation_file: { type: 'string', description: 'A file to write for a later run to go on from.' },
    validate_only: validateOption,
    data_generation_task: { type: 'string', description: `Only ${recipeGenerator}, which is what this task does. Nimba cannot run another Python class.` },
    data_generation_options: { description: 'Has no effect, as in CumulusCI, because recipes take vars and plugin_options. It is here for projects that set it.' },
    ...loadOptions,
  }
  static override outputs = outputs

  async execute(): Promise<TaskResult> {
    const { generator_yaml, vars, num_records: count, num_records_tablename: object, batch_size, replace_database, data_generation_task, data_generation_options, ...options } = this.options
    if ((count === undefined) !== (object === undefined)) throw new NimbaError('INVALID_OPTIONS', 'Use num_records and num_records_tablename together.')
    if (data_generation_task && data_generation_task !== recipeGenerator) {
      throw new NimbaError('NOT_SUPPORTED', `${data_generation_task} is a Python class, which Nimba cannot run. Write a recipe, or make a dataset another way and load it with load_dataset.`)
    }
    if (data_generation_options) this.logger.warn('data_generation_options has no effect. Use vars or plugin_options.')
    const tables = options.database_url && !replace_database ? recordTables(sqliteFile(options.database_url, this.ctx.projectDir)) : []
    if (tables.length) throw new NimbaError('DATABASE_NOT_EMPTY', `The database already has the tables ${tables.join(', ')}. Set replace_database to delete them.`)
    const load = (batches?: string[][]) => generateAndLoad({ ...this.ctx, org: this.org }, generator_yaml, { ...options, recipe_options: vars }, batches)
    if (count === undefined || object === undefined) return load()
    const [total, size] = [toCount(count), toCount(batch_size ?? count)]
    if (size < 1) throw new NimbaError('INVALID_OPTIONS', 'batch_size and num_records have to be at least 1.')
    return load(Array.from({ length: Math.ceil(total / size) }, (_, index) => ['--target-number', String(Math.min(size, total - index * size)), object]))
  }
}

/** A whole number, which may be written as 50_000. */
function toCount(count: Count): number {
  const text = String(count)
  if (!/^\d[\d_]*$/.test(text)) throw new NimbaError('INVALID_OPTIONS', `${text} is not a whole number.`)
  return Number(text.replaceAll('_', ''))
}

function toObjectCount(text: string | undefined): [object: string | undefined, count: number] {
  if (text === undefined) return [undefined, 0]
  const [, object, count] = /^(\w+):(.+)$/.exec(text) ?? []
  if (!object || !count) throw new NimbaError('INVALID_OPTIONS', `Write an object and a number, such as Account:500, not "${text}".`)
  return [object, toCount(count)]
}
