import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LoadSampleData } from '../src/tasks/load-sample-data.js'
import { localOrg } from './server.js'

let directory: string
let close: () => Promise<unknown>
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => { await close(); await rm(directory, { recursive: true, force: true }) })

async function load(files: string[], orgName: string) {
  for (const file of files) {
    await mkdir(dirname(join(directory, 'datasets', file)), { recursive: true })
    await writeFile(join(directory, 'datasets', file), '')
  }
  const server = await localOrg(() => ({ sobjects: [] }))
  close = server.close
  return new LoadSampleData({ projectDir: directory, org: server.org, orgName, logger: noopLogger }, {}).run()
}

it('loads the dataset named after the org before the default one', async () => {
  // Neither folder has a mapping, so the error names the dataset that was chosen.
  const files = ['qa/qa.dataset.sql', 'default/default.dataset.sql']
  expect((await load(files, 'qa')).error?.message).toContain('qa.mapping.yml')
  await close()
  expect((await load(files, 'dev')).error?.message).toContain('default.mapping.yml')
})

it('does nothing without a dataset, and refuses a folder with nothing to load', async () => {
  expect(await load([], 'dev')).toMatchObject({ success: true, data: { writes: [] } })
  await close()
  expect((await load(['default/notes.txt'], 'dev')).error).toMatchObject({ code: 'DATASET_NOT_FOUND' })
})
