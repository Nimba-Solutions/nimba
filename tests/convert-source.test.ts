import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Project } from '../src/project.js'
import { writeFiles } from './metadata.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, {
    'nimba.yml': '{}',
    'sfdx-project.json': JSON.stringify({
      packageDirectories: [{ path: 'app', default: true }], sourceApiVersion: '60.0',
      replacements: [{ filename: 'app/main/default/classes/A.cls', stringToReplace: 'KEEP', replaceWithEnv: 'NIMBA_UNSET' }],
    }),
    'src/package.xml': '<Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>A</members><name>ApexClass</name></types><version>60.0</version></Package>',
    'src/classes/A.cls': 'class A { /* KEEP */ }',
    'src/classes/A.cls-meta.xml': '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>60.0</apiVersion></ApexClass>',
    'app/.gitkeep': '',
  })
})
afterEach(() => rm(directory, { recursive: true, force: true }))
const run = async (task: string, options = {}) => (await Project.load(directory)).runTask(task, options)
const files = async (folder: string) => (await readdir(join(directory, folder), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(({ name }) => name).sort()

it('converts to source format and back, replacing the old folder and leaving the text of the project as it is', async () => {
  expect((await run('dx_convert_to')).data).toEqual({ components: 1 })
  expect(await readdir(join(directory, 'app/main/default/classes'))).toEqual(['A.cls', 'A.cls-meta.xml'])
  await writeFiles(directory, { 'src/classes/Deleted.cls': '' })
  expect((await run('dx_convert_from')).data).toEqual({ components: 1 })
  expect(await files('src')).toEqual(['A.cls', 'A.cls-meta.xml', 'package.xml'])
  expect(await readFile(join(directory, 'src/classes/A.cls'), 'utf8')).toBe('class A { /* KEEP */ }')
})

it('never replaces source of the project, or a folder of something else', async () => {
  await run('dx_convert_to')
  await writeFiles(directory, { 'docs/a.md': 'a' })
  for (const src_dir of ['app', 'app/main', '.', 'unpackaged/pre']) expect((await run('dx_convert_from', { src_dir })).error).toMatchObject({ code: 'PATH_OVERLAPS' })
  expect((await run('dx_convert_from', { src_dir: 'docs' })).error).toMatchObject({ code: 'PATH_EXISTS' })
  expect([await files('docs'), await files('app')]).toEqual([['a.md'], ['.gitkeep', 'A.cls', 'A.cls-meta.xml']])
})
