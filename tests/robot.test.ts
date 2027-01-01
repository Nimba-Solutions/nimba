import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultPolicy, writePolicy } from '../src/salesforce/guards.js'
import { openInViewer } from '../src/services/viewer.js'
import { Robot, RobotLibDoc, RobotTestDoc } from '../src/tasks/robot.js'
import { fakeTool, removeFakeTools } from './fake-tool.js'
import { localOrg } from './server.js'

vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn: (await import('./fake-tool.js')).spawn }))
// A test must not open a browser.
vi.mock('../src/services/viewer.js', () => ({ openInViewer: vi.fn(async () => undefined) }))

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { projectDir = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => {
  removeFakeTools()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const record = `write('seen.json', { args, url: process.env.SF_ORG_INSTANCE_URL, token: process.env.SF_ACCESS_TOKEN });`
const seen = async () => JSON.parse(await readFile(join(projectDir, 'seen.json'), 'utf8'))
async function robot(options = {}, kind: 'scratch' | 'production' = 'scratch') {
  const { org, close: stop } = await localOrg(() => ({}), { kind, guards: [writePolicy(defaultPolicy, async () => false)] })
  close = stop
  const sourceFolder = (name: string) => name === 'npsp' ? join(projectDir, 'fetched') : undefined
  return { org, result: await new Robot({ projectDir, org, orgName: 'dev', logger: noopLogger, sourceFolder }, options).run() }
}

it('runs tests in several processes with pabot, and in one process with robot', async () => {
  await fakeTool(projectDir, 'pabot', record)
  expect((await robot({ processes: 3, testlevelsplit: true, ordering: 'order.txt' })).result.error).toBeUndefined()
  expect((await seen()).args.slice(0, 6)).toEqual(['--pabotlib', '--processes', '3', '--testlevelsplit', '--ordering', 'order.txt'])
  await close()
  await fakeTool(projectDir, 'robot', record)
  await robot({ testlevelsplit: true, ordering: 'order.txt' })
  expect((await seen()).args[0]).toBe('--pythonpath')
})

it('finds the tests and libraries of a source of the project', async () => {
  await fakeTool(projectDir, 'robot', record)
  await robot({ sources: 'npsp', suites: ['npsp:robot/tests', 'tests'] })
  const { args } = await seen()
  expect(args.slice(0, 4)).toEqual(['--pythonpath', projectDir, '--pythonpath', join(projectDir, 'fetched')])
  expect(args.slice(-2)).toEqual([join(projectDir, 'fetched', 'robot/tests'), 'tests'])
  await close()
  expect((await robot({ sources: 'other' })).result.error).toMatchObject({ code: 'SOURCE_NOT_FOUND' })
})

it('gives robot a listener that logs each keyword, when verbose', async () => {
  await fakeTool(projectDir, 'robot', `write('listener.py', read(after('--listener')))`)
  expect((await robot({ verbose: true })).result.error).toBeUndefined()
  expect(await readFile(join(projectDir, 'listener.py'), 'utf8')).toContain('class KeywordLogger')
})

it.each([{ robot_debug: true }, { pdb: true }])('refuses %o, which needs a terminal', async options => {
  await fakeTool(projectDir, 'robot', record)
  expect((await robot(options)).result.error).toMatchObject({ code: 'NOT_SUPPORTED' })
  await expect(seen()).rejects.toMatchObject({ code: 'ENOENT' })
})

it('runs the chosen tests, and gives them the session only through the environment', async () => {
  await fakeTool(projectDir, 'robot', record)
  const { org, result } = await robot({ suites: 'a, b', include: ['x', 'y'], vars: 'V:1', options: 'outputdir:out,loglevel:DEBUG' })
  const robot_outputdir = join(projectDir, 'out')
  expect(result).toMatchObject({ success: true, data: { robot_outputdir } })
  expect(await seen()).toEqual({
    args: ['--pythonpath', projectDir, '--outputdir', robot_outputdir, '--variable', 'ORG:dev',
      '--loglevel', 'DEBUG', '--include', 'x', '--include', 'y', '--variable', 'V:1', 'a', 'b'],
    url: org.connection.instanceUrl, token: 'token',
  })
})

it.each([[3, 'TESTS_FAILED', 'Failed tests: 3'], [252, 'ROBOT_FAILED', 'no such suite']])('fails when robot exits with %i', async (exit, code, message) => {
  await fakeTool(projectDir, 'robot', `console.error('no such suite'); process.exitCode = ${exit}`)
  expect((await robot()).result.error).toMatchObject({ code, message: expect.stringContaining(message) })
})

it('does not start when the user declines changes to the org', async () => {
  await fakeTool(projectDir, 'robot', record)
  expect((await robot({}, 'production')).result.error).toMatchObject({ code: 'WRITE_DECLINED' })
  await expect(seen()).rejects.toMatchObject({ code: 'ENOENT' })
})

it('documents a library', async () => {
  await fakeTool(projectDir, 'libdoc', record)
  const options = { path: 'Lib.robot', output: 'Lib.html', title: 'Ours' }
  expect((await new RobotLibDoc({ projectDir, logger: noopLogger }, options).run()).success).toBe(true)
  expect((await seen()).args).toEqual(['--pythonpath', projectDir, '--name', 'Ours', 'Lib.robot', 'Lib.html'])
  expect(openInViewer).not.toHaveBeenCalled()
  await new RobotLibDoc({ projectDir, logger: noopLogger }, { ...options, preview: true }).run()
  expect(openInViewer).toHaveBeenCalledExactlyOnceWith(join(projectDir, 'Lib.html'))
})

it('documents tests in a folder that need not exist', async () => {
  await fakeTool(projectDir, 'uv', `write(args.at(-1), 'page')`)
  expect((await new RobotTestDoc({ projectDir, logger: noopLogger }, { path: 'tests', output: 'docs/tests.html' }).run()).success).toBe(true)
  expect(await readFile(join(projectDir, 'docs/tests.html'), 'utf8')).toBe('page')
})
