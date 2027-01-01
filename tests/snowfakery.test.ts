import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GenerateDataFromYaml } from '../src/tasks/generate-data-from-yaml.js'
import { LoadSampleData } from '../src/tasks/load-sample-data.js'
import { GenerateAndLoadFromYaml, Snowfakery } from '../src/tasks/snowfakery.js'
import { fakeTool, removeFakeTools } from './fake-tool.js'
import { localOrg, records } from './server.js'

vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn: (await import('./fake-tool.js')).spawn }))

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(projectDir, 'recipe.yml'), '')
  // Makes one Account, whose name is the command line without the paths of the files to write.
  await fakeTool(projectDir, 'snowfakery', `
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(after('--dburl').replace('sqlite:///', ''))
    database.exec('CREATE TABLE Account (id INTEGER PRIMARY KEY, Name TEXT)')
    database.prepare('INSERT INTO Account VALUES (1, ?)').run(args.filter(arg => !/sqlite|mapping\\.yml/.test(arg)).join(' '))
    write(after('--generate-cci-mapping-file'), 'Insert Account: { sf_object: Account, table: Account, fields: [Name] }')`)
})
afterEach(async () => {
  removeFakeTools()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

async function open() {
  const server = await localOrg(({ method, path, soql, body }) => {
    if (soql) return records({ total: 20 })
    if (path.endsWith('/describe')) return { fields: [{ name: 'Name', type: 'string', createable: true }], recordTypeInfos: [] }
    if (method === 'GET') return { sobjects: [{ name: 'Account' }] }
    return body.records.map(() => ({ success: true, id: '001A', errors: [] }))
  })
  close = server.close
  const context = { projectDir, org: server.org, orgName: 'dev', logger: noopLogger }
  /** What the recipe was run with, from the record that reached the org. */
  const loaded = () => server.received.find(({ method }) => method === 'POST')?.body.records[0].Name.replace(/ --dburl --generate-cci-mapping-file --generate-record-type-tables/, '')
  return { context, loaded, received: server.received }
}

it.each([
  [{}, 'recipe.yml'],
  [{ run_until_recipe_repeated: '1_000' }, 'recipe.yml --reps 1000'],
  [{ run_until_records_loaded: 'Account:50' }, 'recipe.yml --target-number 50 Account'],
  [{ run_until_records_in_org: 'Account:50' }, 'recipe.yml --target-number 30 Account'],
  [{ run_until_records_in_org: 'Account:20' }, undefined],
  [{ recipe_options: 'weight:10,color:red' }, 'recipe.yml --option weight 10 --option color red'],
])('makes and loads the records that %o asks for', async (options, expected) => {
  const { context, loaded } = await open()
  const result = await new Snowfakery(context, { recipe: 'recipe.yml', ...options }).run()
  expect(result).toMatchObject({ success: true, data: { writes: expected ? [{ object: 'Account', written: ['001A'] }] : [] } })
  expect(loaded()).toBe(expected)
})

it('uses the loading rules beside the recipe', async () => {
  await writeFile(join(projectDir, 'recipe.load.yml'), '')
  const { context, loaded } = await open()
  await new Snowfakery(context, { recipe: 'recipe.yml' }).run()
  expect(loaded()).toBe('recipe.yml --load-declarations recipe.load.yml')
})

it.each([
  [{ run_until_records_loaded: 'Account' }, 'INVALID_OPTIONS'],
  [{ run_until_records_loaded: 'Account:many' }, 'INVALID_OPTIONS'],
  [{ run_until_records_loaded: 'Account:1', run_until_recipe_repeated: 1 }, 'INVALID_OPTIONS'],
  [{ recipe: 'missing.yml' }, 'RECIPE_NOT_FOUND'],
])('refuses %o', async (options, code) => {
  const { context, loaded } = await open()
  expect((await new Snowfakery(context, { recipe: 'recipe.yml', ...options }).run()).error).toMatchObject({ code })
  expect(loaded()).toBeUndefined()
})

it('runs a recipe under the names that generate_and_load_from_yaml gives the options', async () => {
  const { context, loaded } = await open()
  const options = { generator_yaml: 'recipe.yml', vars: { size: 2 }, num_records: 5, num_records_tablename: 'Account' }
  expect((await new GenerateAndLoadFromYaml(context, options).run()).success).toBe(true)
  expect(loaded()).toBe('recipe.yml --option size 2 --target-number 5 Account')
})

it('makes and loads the records in batches', async () => {
  const { context, received } = await open()
  const options = { generator_yaml: 'recipe.yml', num_records: 5, num_records_tablename: 'Account', batch_size: 2 }
  expect(await new GenerateAndLoadFromYaml(context, options).run()).toMatchObject({ success: true, data: { writes: [{}, {}, {}] } })
  const made = received.filter(({ method }) => method === 'POST').map(({ body }) => /--target-number (\d+)/.exec(body.records[0].Name)?.[1])
  expect(made).toEqual(['2', '2', '1'])
})

it('goes on from one batch to the next, so that later records can point to earlier ones', async () => {
  // Makes a parent only when nothing came before, as a recipe with just_once does, and one child in every batch.
  await fakeTool(projectDir, 'snowfakery', `
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(after('--dburl').replace('sqlite:///', ''))
    const first = !args.includes('--continuation-file')
    const id = first ? 2 : Number(read(after('--continuation-file')))
    database.exec('CREATE TABLE Account (id INTEGER PRIMARY KEY, Name TEXT, ParentId TEXT)')
    if (first) database.exec("INSERT INTO Account VALUES (1, 'Parent', NULL)")
    database.prepare("INSERT INTO Account VALUES (?, 'Child', '1')").run(id)
    write(after('--generate-continuation-file'), String(id + 1))
    write(after('--generate-cci-mapping-file'), 'Insert Account: { sf_object: Account, table: Account, fields: [Name], lookups: { ParentId: { table: Account } } }')`)
  let created = 0
  const server = await localOrg(({ method, path, body }) => {
    if (path.endsWith('/describe')) return { fields: ['Name', 'ParentId'].map(name => ({ name, type: 'string', createable: true, updateable: true })), recordTypeInfos: [] }
    if (method === 'GET') return { sobjects: [{ name: 'Account' }] }
    return body.records.map(({ id }: { id?: string }) => ({ success: true, id: id ?? `new${++created}`, errors: [] }))
  })
  close = server.close
  const options = { generator_yaml: 'recipe.yml', num_records: 2, num_records_tablename: 'Account', batch_size: 1, set_recently_viewed: false }
  expect((await new GenerateAndLoadFromYaml({ projectDir, org: server.org, logger: noopLogger } as never, options).run()).error).toBeUndefined()
  const sent = server.received.filter(({ method }) => method !== 'GET').flatMap(({ body }) => body.records)
  expect(sent.filter(({ Name }) => Name === 'Parent')).toHaveLength(1)
  expect(sent.filter(({ ParentId }) => ParentId).map(({ ParentId }) => ParentId)).toEqual(['new1', 'new1'])
})

it('checks one record strictly, and loads nothing, with validate_only', async () => {
  const { context, received } = await open()
  const seen = async (field: string) => {
    await fakeTool(projectDir, 'snowfakery', `
      write('args.json', args)
      write(after('--generate-cci-mapping-file'), 'Insert Account: { sf_object: Account, table: Account, fields: [${field}] }')`)
    return new Snowfakery(context, { recipe: 'recipe.yml', run_until_records_loaded: 'Account:500', validate_only: true }).run()
  }
  expect(await seen('Name')).toMatchObject({ success: true, data: { validation_result: { errors: [] } } })
  expect(JSON.parse(await readFile(join(projectDir, 'args.json'), 'utf8')).slice(-4)).toEqual(['--strict-mode', '--target-number', '1', 'Account'])
  expect(await seen('Nope__c')).toMatchObject({ success: false, error: { code: 'INVALID_MAPPING' }, data: { validation_result: { errors: [expect.stringContaining('Nope__c')] } } })
  expect(received.filter(({ method }) => method !== 'GET')).toEqual([])
})

it('keeps the records in a new working directory, and refuses one that exists', async () => {
  const { context } = await open()
  const run = () => new Snowfakery(context, { recipe: 'recipe.yml', working_directory: 'kept' }).run()
  expect((await run()).error).toBeUndefined()
  expect(await readFile(join(projectDir, 'kept/mapping.yml'), 'utf8')).toContain('Insert Account')
  expect((await run()).error).toMatchObject({ code: 'FOLDER_EXISTS' })
})

it('replaces the records of a database only when replace_database is set', async () => {
  const { context, received } = await open()
  const run = (options = {}) => new GenerateAndLoadFromYaml(context, { generator_yaml: 'recipe.yml', database_url: 'sqlite:///kept.db', ...options }).run()
  expect((await run()).error).toBeUndefined()
  expect((await run()).error).toMatchObject({ code: 'DATABASE_NOT_EMPTY', message: expect.stringContaining('Account') })
  expect((await run({ replace_database: true })).error).toBeUndefined()
  expect(received.filter(({ method }) => method === 'POST')).toHaveLength(2)
})

it.each([
  [Snowfakery, { recipe: 'recipe.yml', enable_rollback: true, run_until_recipe_repeated: 2 }, 'INVALID_OPTIONS'],
  [GenerateAndLoadFromYaml, { generator_yaml: 'recipe.yml', enable_rollback: true, num_records: 2, num_records_tablename: 'Account', batch_size: 1 }, 'INVALID_OPTIONS'],
  [GenerateAndLoadFromYaml, { generator_yaml: 'recipe.yml', data_generation_task: 'tasks.Ours' }, 'NOT_SUPPORTED'],
])('refuses what it cannot do before it makes a record: %o %o', async (Task, options, code) => {
  const { context, received } = await open()
  expect((await new Task(context, options as never).run()).error).toMatchObject({ code })
  expect(received.filter(({ method }) => method !== 'GET')).toEqual([])
})

it('goes on from the earlier run in the working directory', async () => {
  await fakeTool(projectDir, 'snowfakery', `
    write(after('--generate-continuation-file'), (args.includes('--continuation-file') ? read(after('--continuation-file')) : '') + 'run ')
    write('args.json', args)`)
  const generate = (options = {}) => new GenerateDataFromYaml({ projectDir, logger: noopLogger }, { generator_yaml: 'recipe.yml', working_directory: 'work', ...options }).run()
  expect((await generate()).data).toEqual({ database_url: 'sqlite:///generated_data.db' })
  expect((await generate({ plugin_options: 'pid:7', num_records: 3, num_records_tablename: 'Account' })).success).toBe(true)
  expect(await readFile(join(projectDir, 'work/continuation.yml'), 'utf8')).toBe('run run ')
  expect(JSON.parse(await readFile(join(projectDir, 'args.json'), 'utf8')).slice(-6)).toEqual(['--plugin-option', 'pid', '7', '--target-number', '3', 'Account'])
  expect((await generate({ num_records: 3 })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('loads the recipe of a sample dataset', async () => {
  await mkdir(join(projectDir, 'datasets/dev'), { recursive: true })
  await writeFile(join(projectDir, 'datasets/dev/dev.recipe.yml'), '')
  const { context, loaded } = await open()
  expect((await new LoadSampleData(context, {}).run()).success).toBe(true)
  expect(loaded()).toBe(join('datasets', 'dev', 'dev.recipe.yml'))
})
