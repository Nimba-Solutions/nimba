import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import { recoveryConfig } from '@db-lyon/flowkit/recovery'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(() => { vi.unstubAllEnvs() })
afterEach(() => rm(directory, { recursive: true, force: true }))
const project = async (yaml: string) => {
  await writeFile(join(directory, 'nimba.yml'), yaml)
  return Project.load(directory)
}

it('runs a project flow over the built-in tasks, with step options and references', async () => {
  const flows = `
flows:
  hello:
    steps:
      1: { task: command, options: { command: 'node -e "process.stdout.write(String(6*7))"' } }
      2: { task: command, options: { command: 'echo unset' } }
`
  const result = await (await project(flows)).runFlow('hello', { 2: { command: 'node -e "process.stdout.write(\'last\')"' } })
  expect(result.error).toBeUndefined()
  expect(result.steps.map(step => step.result?.data?.output)).toEqual(['42', 'last'])
})

it('loads validation flows with recovery enabled and rejects invalid recovery settings', async () => {
  const loaded = await project('fix: true\nfix_options: { apply: commit, max_attempts: 3 }')
  expect(loaded.config.flows.ci_validate_source).toBeDefined()
  await expect(project('recovery: { enabled: true }')).rejects.toThrow('recovery')
  await expect(project('fix_options: { apply: merge }')).rejects.toThrow('apply')
})

it('keeps commit instructions separate from recovery permissions and model settings', async () => {
  const input = 'fix: { enabled: true, commit: { instructions: "Use Gitmoji" } }'
  expect((await project(input)).config.fix).toBe(true)
  expect(recoveryConfig(input)).toEqual({ ...recoveryConfig('fix: true'), commitInstructions: 'Use Gitmoji' })
  expect(recoveryConfig(input.replace('true', 'false')).enabled).toBe(false)
  await expect(project(input.replace('Use Gitmoji', ' '))).rejects.toThrow('instructions')
  await expect(project(input.replace('enabled: true, ', ''))).rejects.toThrow('enabled')
})

it('describes every built-in task', async () => {
  const loaded = await project('tasks: {}')
  const runner = await loaded.runner()
  for (const name of Object.keys(loaded.config.tasks)) expect(await runner.describeTask(name)).toMatchObject({ name })
})

it('fails an org task that names no org, and an option of the wrong type, before anything runs', async () => {
  const loaded = await project('tasks: {}')
  expect((await loaded.runTask('query', { query: 'SELECT Id FROM User' })).error).toMatchObject({ code: 'ORG_REQUIRED' })
  expect((await loaded.runTask('deploy', { check_only: 'maybe' })).error?.message).toContain('check_only')
})

it('refuses an unknown key and an unknown write rule', async () => {
  await expect(project('flowz: {}')).rejects.toThrow('flowz')
  await expect(project('writes: { production: sometimes }')).rejects.toThrow()
})

it('opens the default org only for a task or flow that uses it', async () => {
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, directory)
  const loaded = await project("orgs: { scratch: { dev: {} } }\nflows: { local: { steps: { 1: { task: command, options: { command: 'echo hi' } } } }, remote: { steps: { 1: { flow: local }, 2: { task: deploy } } } }")
  await loaded.orgs.setDefault('dev')
  const opened = vi.spyOn(loaded.orgs, 'username').mockRejectedValue(new Error('opened'))
  expect((await loaded.runTask('command', { command: 'echo hi' })).success).toBe(true)
  expect((await loaded.runFlow('local')).success).toBe(true)
  expect(opened).not.toHaveBeenCalled()
  await expect(loaded.runTask('deploy')).rejects.toThrow('opened')
  await expect(loaded.runFlow('remote')).rejects.toThrow('opened')
})
