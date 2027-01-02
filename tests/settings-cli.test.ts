import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { settingsCommands } from '../src/cli/settings.js'
import { changeSettings, settings } from '../src/policy.js'

vi.mock('../src/policy.js', () => ({ settings: vi.fn(), changeSettings: vi.fn() }))
vi.mock('../src/cli/run-style.js', () => ({ paint: (_tone: string, text: string) => text }))

const snapshot: ReturnType<typeof settings> = {
  project: 'project-v1', user: 'user-v2',
  entries: {
    scripts: { value: 'deny', source: 'project', ignored: ['user'], description: 'Script execution' },
    plugins: { value: 'allow', source: 'default', ignored: [], description: 'Plugin activation' },
    apex: { value: 'allow', source: 'default', ignored: [], description: 'Anonymous Apex' },
    modelData: { value: 'allow', source: 'default', ignored: [], description: 'Model requests' },
    metadataCache: { value: 'allow', source: 'default', ignored: [], description: 'Metadata cache' },
    embeddingModel: { value: null, source: 'default', ignored: [], description: 'Embedding model' },
    maxRequests: { value: null, source: 'default', ignored: [], description: 'Request limit' },
    model: { value: { provider: 'openai', model: 'gpt-4.1-mini' }, source: 'default', ignored: [], description: 'Model selection' },
  },
}
let stdout: string

beforeEach(() => {
  stdout = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true })
  vi.mocked(settings).mockReturnValue(snapshot)
  vi.mocked(changeSettings).mockReturnValue({ ...snapshot, project: 'project-v2' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

async function run(...args: string[]) {
  const cli = new Command().exitOverride().enablePositionalOptions()
  settingsCommands(cli)
  await cli.parseAsync(['settings', ...args], { from: 'user' })
}

it('lists both revisions and the effective settings without changing them', async () => {
  await run('list', '--json')
  expect(JSON.parse(stdout)).toEqual(snapshot)
  stdout = ''
  await run('list', 'scripts')
  expect(stdout).toContain('deny · project')
  expect(stdout).toContain('Ignored · user')
  expect(stdout).toContain('Script execution')
  expect(stdout).toContain(snapshot.user)
  expect(stdout).toContain(snapshot.project)
  expect(stdout).not.toContain('maxRequests')
  expect(changeSettings).not.toHaveBeenCalled()
})

it('sets a project value against the current revision and returns the new one', async () => {
  await run('set', 'scripts', 'deny', '--json')
  expect(changeSettings).toHaveBeenCalledWith(process.cwd(), 'project', snapshot.project, { scripts: 'deny' }, false)
  expect(JSON.parse(stdout)).toEqual({ user: snapshot.user, project: 'project-v2', entries: { scripts: snapshot.entries.scripts } })
})

it('previews a numeric limit and resets a user setting at a specified revision', async () => {
  await run('set', 'maxRequests', '12', '--user', '--preview')
  expect(changeSettings).toHaveBeenCalledWith(process.cwd(), 'user', snapshot.user, { maxRequests: 12 }, true)
  expect(stdout).toContain('No settings saved')
  stdout = ''
  await run('reset', 'maxRequests', '--user', '--revision', 'expected', '--json')
  expect(changeSettings).toHaveBeenLastCalledWith(process.cwd(), 'user', 'expected', { maxRequests: null }, false)
  expect(JSON.parse(stdout).entries.maxRequests.value).toBeNull()
})

it('passes the selected model as an object', async () => {
  const model = { provider: 'openai-compatible', model: 'local', endpoint: 'http://127.0.0.1:8080/v1' }
  await run('set', 'model', JSON.stringify(model))
  expect(changeSettings).toHaveBeenCalledWith(process.cwd(), 'project', snapshot.project, { model }, false)
})

it('limits a named query to one entry and prevents terminal control sequences in human output', async () => {
  await run('list', 'model', '--json')
  expect(JSON.parse(stdout).entries).toEqual({ model: snapshot.entries.model })
  stdout = ''
  vi.mocked(settings).mockReturnValueOnce({
    ...snapshot,
    entries: { ...snapshot.entries, scripts: { ...snapshot.entries.scripts, source: 'project\n\u001b[2J\u202e' } },
  })
  await run('list', 'scripts')
  expect(stdout).not.toMatch(/project\n|\u001b|\u202e/)
})

it.each([
  ['list', 'constructor'], ['reset', '__proto__'], ['set', 'unknown', 'allow'],
  ['set', 'maxRequests', '0'], ['set', 'maxRequests', '1.1'], ['set', 'maxRequests', '1e2'],
  ['set', 'maxRequests', '9007199254740992'], ['set', 'model', 'null'],
  ['set', 'model', '{"provider":"team","model":"test","key":"secret"}'],
  ['set', 'model', 'secret{'], ['set', 'scripts', 'allow\ndeny'], ['set', 'scripts', 'yes'],
  ['set', 'model', JSON.stringify({ provider: 'team', model: 'test\u202esecret' })],
])('rejects invalid input for %s %s without echoing it', async (...args) => {
  await expect(run(...args)).rejects.toMatchObject({ code: expect.stringMatching(/^(INVALID|UNKNOWN)_SETTING$/),
    message: expect.not.stringContaining('secret') })
  expect(changeSettings).not.toHaveBeenCalled()
  expect(stdout).toBe('')
})

it('never retries a rejected revision', async () => {
  vi.mocked(changeSettings).mockImplementationOnce(() => { throw new Error('Revision conflict') })
  await expect(run('reset', 'model', '--revision', 'old')).rejects.toThrow('Revision conflict')
  expect(changeSettings).toHaveBeenCalledExactlyOnceWith(process.cwd(), 'project', 'old', { model: null }, false)
  expect(stdout).toBe('')
})

it('previews, persists and resets a cap in an isolated checkout', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-settings-'))
  try {
    const root = join(home, 'project')
    await mkdir(root)
    for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
    expect(homedir()).toBe(home)
    for (const key of ['NIMBA_POLICY', 'NIMBA_AI_MODEL', 'NIMBA_AI_PROVIDER', 'NIMBA_AI_ENDPOINT']) vi.stubEnv(key, undefined)
    const actual = await vi.importActual<typeof import('../src/policy.js')>('../src/policy.js')
    vi.mocked(settings).mockImplementation(() => actual.settings(root))
    vi.mocked(changeSettings).mockImplementation((_cwd, ...args) => actual.changeSettings(root, ...args))
    await run('set', 'maxRequests', '3', '--preview', '--json')
    const preview = JSON.parse(stdout)
    expect(preview.entries.maxRequests.value).toBe(3)
    expect(actual.settings(root).entries.maxRequests.value).toBeNull()
    await run('set', 'maxRequests', '3', '--revision', preview.project)
    expect(actual.settings(root).entries.maxRequests.value).toBe(3)
    await expect(run('reset', 'maxRequests', '--revision', preview.project)).rejects.toMatchObject({ code: 'SETTINGS_CHANGED' })
    stdout = ''
    await run('reset', 'maxRequests')
    expect(stdout).toContain('Built-in limit only')
    expect(actual.settings(root).entries.maxRequests.value).toBeNull()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
