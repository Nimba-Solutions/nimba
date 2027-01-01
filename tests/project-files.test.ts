import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Project } from '../src/project.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(directory, 'nimba.yml'), 'tasks: {}')
  await mkdir(join(directory, 'src/classes'), { recursive: true })
})
afterEach(() => rm(directory, { recursive: true, force: true }))
const run = async (task: string, options: Record<string, unknown>) => (await Project.load(directory)).runTask(task, options)
const file = (name: string) => join(directory, 'src/classes', name)

it('replaces text in matching files only, up to a limit, and takes $ literally', async () => {
  await writeFile(file('A.cls'), 'x x x')
  await writeFile(file('A.txt'), 'x')
  const result = await run('find_replace', { find: 'x', replace: '$&', path: 'src', file_pattern: '*.cls', max: 2 })
  expect(result).toMatchObject({ success: true, data: { changed: 1 } })
  expect([await readFile(file('A.cls'), 'utf8'), await readFile(file('A.txt'), 'utf8')]).toEqual(['$& $& x', 'x'])
  expect((await run('find_replace', { find: 'x', replace: 'NIMBA_UNSET', env_replace: true, path: 'src' })).error).toMatchObject({ code: 'MISSING_VARIABLE' })
})

const custom = (task: string, options: object) => writeFile(join(directory, 'nimba.yml'), JSON.stringify({ tasks: { it: { class_path: task, options } } }))
const runIt = async (task: string, options: object) => {
  await custom(task, options)
  return (await Project.load(directory)).runTask('it')
}

it('deletes files and folders that match', async () => {
  for (const name of ['A.cls', 'B.cls', '.hidden']) await writeFile(file(name), '')
  expect((await runIt('nimba.Delete', { path: ['*.cls', 'gone'], chdir: 'src/classes' })).data).toEqual({ deleted: ['A.cls', 'B.cls'].map(name => join('src', 'classes', name)) })
  expect((await runIt('nimba.Delete', { path: '**', chdir: 'src/classes' })).data).toEqual({ deleted: [] })
  expect(await readdir(join(directory, 'src/classes'))).toEqual(['.hidden'])
  expect((await runIt('nimba.Delete', { path: 'src' })).success).toBe(true)
  expect(await readdir(directory)).toEqual(['nimba.yml'])
})

it('refuses to delete anything when one path is outside the project, or is the project', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'nimba-outside-'))
  try {
    await writeFile(join(outside, 'kept'), '')
    await symlink(outside, join(directory, 'link'), 'junction')
    for (const path of [join(outside, 'kept'), 'link/kept', '../*', directory]) {
      expect((await runIt('nimba.Delete', { path: ['src', path] })).error).toMatchObject({ code: 'OUTSIDE_PROJECT' })
    }
    expect((await runIt('nimba.Delete', { path: '*', chdir: '..' })).error).toMatchObject({ code: 'OUTSIDE_PROJECT' })
    expect((await stat(join(directory, 'src/classes'))).isDirectory()).toBe(true)
    // The link itself is in the project, and what it leads to is not.
    expect((await runIt('nimba.Delete', { path: 'link' })).data).toEqual({ deleted: ['link'] })
    expect(await readdir(outside)).toEqual(['kept'])
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

it('unpacks one folder of a downloaded zip, and never writes outside the folder', async () => {
  const served = async (names: string[]) => {
    const zip = new JSZip()
    for (const name of names) zip.file(name, name)
    return zip.generateAsync({ type: 'nodebuffer' })
  }
  const zips: Record<string, Buffer> = { '/good.zip': await served(['repo/a/b.txt', 'other.txt']), '/bad.zip': await served(['ok.txt', '../../bad.txt']) }
  const server = createServer(({ url }, response) => void response.writeHead(zips[url!] ? 200 : 404).end(zips[url!]))
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    expect((await runIt('nimba.DownloadZip', { url: `${url}/good.zip`, dir: 'got/it', subfolder: 'repo' })).success).toBe(true)
    expect(await readdir(join(directory, 'got/it'))).toEqual(['a'])
    expect(await readFile(join(directory, 'got/it/a/b.txt'), 'utf8')).toBe('repo/a/b.txt')
    expect((await runIt('nimba.DownloadZip', { url: `${url}/good.zip`, dir: 'other', subfolder: 'none' })).error).toMatchObject({ code: 'PATH_NOT_FOUND' })
    expect((await runIt('nimba.DownloadZip', { url: `${url}/none.zip`, dir: 'other' })).error).toMatchObject({ code: 'DOWNLOAD_FAILED' })
    await expect(stat(join(directory, 'other'))).rejects.toThrow()
    // A path that leads out of the zip ends up in the folder, not outside it.
    await runIt('nimba.DownloadZip', { url: `${url}/bad.zip`, dir: 'deep/er' })
    expect((await readdir(join(directory, 'deep/er'))).sort()).toEqual(['bad.txt', 'ok.txt'])
    expect(await readdir(join(directory, 'deep'))).toEqual(['er'])
    expect(await readdir(directory)).not.toContain('bad.txt')
  } finally {
    await new Promise(done => server.close(done))
  }
})

it('removes the elements an XPath selects, and keeps the rest of the file as it was', async () => {
  const text = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n    <!-- kept -->${body}\n    <label>It&apos;s &quot;x&quot; &amp; y</label>\n</CustomObject>\n`
  const [one, two] = ['One', 'Two'].map(name => `\n    <fields>\n        <fullName>${name}</fullName>\n    </fields>`)
  await writeFile(file('A.object'), text(`${one}${two}`))
  const run = async (options: object) => (await Project.load(directory)).runTask('remove_metadata_xml_elements', { ...options })
  expect((await run({ path: 'src/**/*.object', xpath: "//ns:fields[re:match(ns:fullName, '^T')]" })).data).toEqual({ changed: [join('src', 'classes', 'A.object')] })
  expect(await readFile(file('A.object'), 'utf8')).toBe(text(one!))
  expect((await run({ elements: [{ path: '*.object', xpath: '//ns:none' }], chdir: 'src/classes', output_style: 'salesforce' })).data).toEqual({ changed: [] })
  expect((await run({ path: 'src/**/*.object', xpath: '//ns:fields[' })).error).toMatchObject({ code: 'INVALID_XML' })
  expect((await run({ path: 'src' })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('removes what an Enterprise Edition org refuses from the objects, and reverts to the original', async () => {
  const object = (content: string) => `<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">${content}</CustomObject>`
  const source = object('<fieldSets><availableFields><field>A</field></availableFields><fullName>F</fullName></fieldSets><visibility>Protected</visibility><listViews><visibility>Public</visibility></listViews>')
  await writeFile(file('A.object'), source)
  expect((await run('create_unmanaged_ee_src', {})).data).toEqual({ changed: 1 })
  expect(await readFile(file('A.object'), 'utf8')).toBe(object('<fieldSets><fullName>F</fullName></fieldSets><listViews><visibility>Public</visibility></listViews>'))
  expect((await run('revert_unmanaged_ee_src', {})).success).toBe(true)
  expect(await readFile(file('A.object'), 'utf8')).toBe(source)
})

it("replaces what a regular expression matches, with CumulusCI's names for its groups", async () => {
  await writeFile(file('A.cls'), 'v1.2 v3.4')
  await runIt('nimba.FindReplaceRegex', { find: 'v(?P<major>\\d+)\\.(\\d+)', replace: '$1-\\2-\\g<major>', path: 'src' })
  expect(await readFile(file('A.cls'), 'utf8')).toBe('$1-2-1 $1-4-3')
  await runIt('nimba.FindReplaceRegex', { find: '\\$1', replace: 'v', path: 'src', max: 1 })
  expect(await readFile(file('A.cls'), 'utf8')).toBe('v-2-1 $1-4-3')
  expect((await runIt('nimba.FindReplaceRegex', { find: '(', path: 'src' })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('copies a file over another', async () => {
  await writeFile(file('A.cls'), 'new')
  await writeFile(file('B.cls'), 'old')
  expect((await runIt('nimba.CopyFile', { src: 'src/classes/A.cls', dest: 'src/classes/B.cls' })).success).toBe(true)
  expect(await readFile(file('B.cls'), 'utf8')).toBe('new')
})

it('sets the API version, and the versions of packages the project depends on, in -meta.xml files only', async () => {
  const meta = (api: string, major: number, minor: number) => `<ApexClass><apiVersion>${api}</apiVersion>`
    + `<packageVersions><majorNumber>${major}</majorNumber><minorNumber>${minor}</minorNumber><namespace>base</namespace></packageVersions>`
    + '<packageVersions><majorNumber>1</majorNumber><minorNumber>1</minorNumber><namespace>other</namespace></packageVersions></ApexClass>'
  await writeFile(file('A.cls-meta.xml'), meta('50.0', 1, 0))
  await writeFile(file('A.xml'), meta('50.0', 1, 0))
  expect((await run('meta_xml_apiversion', { dir: 'src', version: 67 })).data).toEqual({ changed: 1 })
  expect((await run('meta_xml_dependencies', { dir: 'src', dependencies: [{ namespace: 'base', version: '3.12' }] })).data).toEqual({ changed: 1 })
  expect(await readFile(file('A.cls-meta.xml'), 'utf8')).toBe(meta('67.0', 3, 12))
  expect(await readFile(file('A.xml'), 'utf8')).toBe(meta('50.0', 1, 0))
  expect((await run('meta_xml_apiversion', { dir: 'src', version: 'v67' })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('uncomments managed annotations, keeps the original, and reverts to it', async () => {
  const source = '//cumulusci-managed@Deprecated\nclass A {}'
  const options = { path: 'src', revert_path: 'src.orig' }
  await writeFile(file('A.cls'), source)
  expect(await run('create_managed_src', options)).toMatchObject({ success: true, data: { changed: 1 } })
  expect(await readFile(file('A.cls'), 'utf8')).toBe('@Deprecated\nclass A {}')
  expect((await run('create_managed_src', options)).error).toMatchObject({ code: 'PATH_EXISTS' })
  expect((await run('revert_managed_src', options)).success).toBe(true)
  expect(await readFile(file('A.cls'), 'utf8')).toBe(source)
  await expect(stat(join(directory, 'src.orig'))).rejects.toThrow()
})
