import { copyFile, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { NimbaError } from '../errors.js'
import { exists } from '../metadata/source.js'
import { toList, toPairs, type List, type Pairs } from '../options.js'
import { runTool, type Tool } from './external-tool.js'
import type { NimbaContext } from './task.js'

const snowfakery: Tool = { command: 'snowfakery', install: 'uv tool install snowfakery --with "setuptools<81"' }

/** Run a Snowfakery recipe. `args` says what to do with the records. */
export async function runSnowfakery(context: NimbaContext, recipe: string, recipeOptions: Pairs | undefined, args: readonly string[]): Promise<void> {
  if (!await exists(resolve(context.projectDir, recipe))) throw new NimbaError('RECIPE_NOT_FOUND', `There is no recipe at ${recipe}.`)
  const options = Object.entries(toPairs(recipeOptions)).flatMap(([name, value]) => ['--option', name, String(value)])
  const { code, output } = await runTool(snowfakery, { args: [recipe, ...options, ...args] }, context)
  if (code !== 0) throw new NimbaError('SNOWFAKERY_FAILED', `Snowfakery could not run ${recipe}.\n${output}`)
}

export type RecordsToMake = {
  recipe: string; recipeOptions?: Pairs; pluginOptions?: Pairs; loadingRules?: List
  databaseUrl: string
  /** Where to write a mapping for the records. */
  mappingFile?: string
  /** What tells Snowfakery when to stop. Without it, the recipe runs once. */
  target?: readonly string[]
  /** Check the whole recipe before it makes a record. */
  strict?: boolean
  /** A file from an earlier run to go on from, and one to write for a later run. */
  continuationFile?: string; nextContinuationFile?: string
  /** A folder that keeps the continuation file between runs, as continuation.yml. */
  folder?: string
}

/** Make records in a database with a recipe. */
export async function makeRecords(context: NimbaContext, { recipe, recipeOptions, pluginOptions, loadingRules, databaseUrl, mappingFile, target = [], strict, folder, ...files }: RecordsToMake): Promise<void> {
  const inProject = (path: string) => resolve(context.projectDir, path)
  const kept = folder && join(inProject(folder), 'continuation.yml')
  const earlier = files.continuationFile ? inProject(files.continuationFile) : kept && await exists(kept) ? kept : undefined
  if (earlier && !await exists(earlier)) throw new NimbaError('FILE_NOT_FOUND', `There is no continuation file at ${earlier}.`)
  const later = files.nextContinuationFile ? inProject(files.nextContinuationFile) : folder ? join(inProject(folder), 'continuation_next.yml') : undefined
  const flags = { '--continuation-file': earlier, '--generate-continuation-file': later }
  await runSnowfakery(context, recipe, recipeOptions, [
    '--dburl', databaseUrl, ...mappingFile ? ['--generate-cci-mapping-file', mappingFile] : [], '--generate-record-type-tables',
    ...Object.entries(flags).flatMap(([flag, value]) => value ? [flag, value] : []),
    ...toList(loadingRules).flatMap(path => ['--load-declarations', path]),
    ...Object.entries(toPairs(pluginOptions)).flatMap(([name, value]) => ['--plugin-option', name, String(value)]),
    ...strict ? ['--strict-mode'] : [],
    ...target,
  ])
  if (kept && later && await exists(later)) await (files.nextContinuationFile ? copyFile : rename)(later, kept)
}
