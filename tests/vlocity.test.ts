import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultPolicy, writePolicy } from '../src/salesforce/guards.js'
import { omniStudioSites, Vlocity, VlocityPackDeploy, VlocityPackExport } from '../src/tasks/vlocity.js'
import { fakeTool, removeFakeTools } from './fake-tool.js'
import { localOrg } from './server.js'

vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn: (await import('./fake-tool.js')).spawn }))

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(projectDir, 'job.yaml'), 'projectPath: .')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  removeFakeTools()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const record = `write('seen.json', { args, job: args.includes('-job') && read(after('-job')) });`
const seen = async () => JSON.parse(await readFile(join(projectDir, 'seen.json'), 'utf8'))
async function run(Task: typeof VlocityPackDeploy | typeof VlocityPackExport | typeof Vlocity, options: object, kind: 'scratch' | 'production' = 'scratch') {
  const { org, close: stop } = await localOrg(() => ({}), { kind, guards: [writePolicy(defaultPolicy, async () => false)] })
  close = stop
  return { username: org.identity.username, result: await new Task({ projectDir, org, logger: noopLogger }, options as never).run() }
}

it('exports with the job file and the user of the org, and keeps quoted arguments together', async () => {
  await fakeTool(projectDir, 'vlocity', record)
  const { username, result } = await run(VlocityPackExport, { job_file: 'job.yaml', extra: `-depth 0 -folder "my packs"` })
  expect(result.error).toBeUndefined()
  expect((await seen()).args).toEqual(['packExport', '-job', 'job.yaml', '-sfdx.username', username, '-depth', '0', '-folder', 'my packs'])
})

it('gives the npm token to the tool in a copy of the job file, which it deletes even after a failure', async () => {
  vi.stubEnv('MY_KEY', 'secret')
  await fakeTool(projectDir, 'vlocity', `${record}; console.log('No such pack'); process.exitCode = 1`)
  const { result } = await run(VlocityPackDeploy, { job_file: 'job.yaml', npm_auth_key_env: 'MY_KEY' })
  expect(result.error).toMatchObject({ code: 'VLOCITY_FAILED', message: expect.stringContaining('No such pack') })
  const { args, job } = await seen()
  expect(job).toBe('projectPath: .\nnpmAuthKey: "secret"\n')
  expect(args.join(' ')).not.toContain('secret')
  expect(await readFile(join(projectDir, 'job.yaml'), 'utf8')).toBe('projectPath: .')
  expect((await readdir(projectDir)).sort()).toEqual(['job.yaml', 'seen.json', 'vlocity.mjs'])
})

it('does not start the tool when the user declines changes to the org', async () => {
  await fakeTool(projectDir, 'vlocity', record)
  expect((await run(Vlocity, { command: 'packExport' }, 'production')).result.error).toMatchObject({ code: 'WRITE_DECLINED' })
  await expect(seen()).rejects.toMatchObject({ code: 'ENOENT' })
})

it.runIf(process.platform === 'win32')('starts a tool that npm installed on Windows, with its arguments unchanged', async () => {
  const bin = join(projectDir, 'bin')
  await mkdir(join(bin, 'node_modules', 'vlocity'), { recursive: true })
  await writeFile(join(bin, 'vlocity.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\vlocity\\cli.js" %*\r\n')
  await writeFile(join(bin, 'node_modules', 'vlocity', 'cli.js'), 'require("fs").writeFileSync("seen.json", JSON.stringify({ args: process.argv.slice(2) }))')
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`)
  expect((await run(Vlocity, { command: `x "a & b" 50%PATH%` })).result.error).toBeUndefined()
  expect((await seen()).args).toEqual(['x', 'a & b', '50%PATH%'])
})

it('works out the OmniStudio sites of production and scratch orgs', () => {
  expect(omniStudioSites('https://acme.my.salesforce.com', 'NA1', 'omnistudio')).toEqual({
    OmniStudioVisualforce: 'https://acme--omnistudio.NA1.visual.force.com',
    OmniStudioLegacyVisualforce: 'https://acme--omnistudio.vf.force.com',
    OmniStudioLightning: 'https://acme.lightning.force.com',
  })
  expect(omniStudioSites('https://acme.scratch.my.salesforce.com/', 'CS1', 'ns')).toEqual({
    OmniStudioVisualforce: 'https://acme--ns.CS1.visual.force.com',
    OmniStudioLegacyVisualforce: 'https://acme--ns.scratch.vf.force.com',
    OmniStudioLightning: 'https://acme.scratch.lightning.force.com',
  })
})
