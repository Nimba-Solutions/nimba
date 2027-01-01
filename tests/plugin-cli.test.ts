import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { pluginCommands } from '../src/cli/plugin.js'
import { ask } from '../src/cli/terminal.js'
import { listPlugins, managePlugins, pluginView } from '../src/plugins.js'

vi.mock('../src/plugins.js', () => ({ listPlugins: vi.fn(), managePlugins: vi.fn(), pluginView: vi.fn() }))
vi.mock('../src/cli/run-style.js', () => ({ paint: (_tone: string, text: string) => text }))
vi.mock('../src/cli/terminal.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/cli/terminal.js')>(), ask: vi.fn(),
}))

const plugin = { name: '@team/apex', version: '1.2.3', integrity: 'sha512-signed', permissions: ['workflows', 'org:read'],
  daemon: true, status: 'ready' as const }
let stdout: string, stderr: string

function terminal(interactive: boolean) {
  for (const stream of [process.stdin, process.stderr]) {
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY')
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: interactive })
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor)
      else Reflect.deleteProperty(stream, 'isTTY')
    })
  }
}

beforeEach(() => {
  stdout = stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true })
  vi.mocked(managePlugins).mockImplementation(async (_root, operation, _spec, approve) => {
    if (operation !== 'uninstall' && !await approve(plugin)) throw new Error('Approval denied')
    return [plugin]
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

async function run(...args: string[]) {
  const cli = new Command().exitOverride().enablePositionalOptions()
  pluginCommands(cli)
  await cli.parseAsync(['plugin', ...args], { from: 'user' })
}

it.each([
  ['install', undefined], ['install', './my plugin'], ['install', '@team/apex@1.2.3'],
  ['update', '@team/apex'], ['update', '@team/apex@2.0.0'], ['update', '../plugin'],
] as const)('passes the %s spec %s unchanged with explicit trust', async (operation, spec) => {
  terminal(false)
  await run(operation, ...spec ? [spec] : [], '--trust', '--json')
  expect(managePlugins).toHaveBeenCalledWith(process.cwd(), operation, spec, expect.any(Function))
  expect(ask).not.toHaveBeenCalled()
  expect(JSON.parse(stdout)).toEqual([plugin])
  expect(stderr).toContain(plugin.integrity)
})

it('shows the exact plugin and permissions before asking for approval', async () => {
  terminal(true)
  vi.mocked(ask).mockImplementation(async () => {
    expect(stderr).toContain('@team/apex@1.2.3')
    expect(stderr).toContain(plugin.integrity)
    expect(stderr).toContain('workflows, org:read')
    expect(stderr).toContain('daemon')
    return 'yes'
  })
  await run('install', './local')
  expect(ask).toHaveBeenCalledOnce()
  expect(stdout).toContain('ready')
})

it('asks about each package restored from the lockfile and denies an empty answer', async () => {
  terminal(true)
  vi.mocked(ask).mockResolvedValueOnce('y').mockResolvedValueOnce('')
  vi.mocked(managePlugins).mockImplementationOnce(async (_root, _operation, _spec, approve) => {
    expect(await approve(plugin)).toBe(true)
    expect(await approve({ ...plugin, name: 'flows', daemon: false, permissions: ['workflows'] })).toBe(false)
    return []
  })
  await run('install')
  expect(ask).toHaveBeenCalledTimes(2)
  expect(stderr).toContain('flows@1.2.3')
})

it('denies noninteractive restores even if an environment variable requests trust', async () => {
  terminal(false)
  vi.stubEnv('NIMBA_TRUST', 'true')
  await expect(run('install', '--json')).rejects.toThrow('Approval denied')
  expect(ask).not.toHaveBeenCalled()
  expect(stderr).toContain('--trust')
  expect(stdout).toBe('')
})

it('lists every status without granting trust and removes by name', async () => {
  const statuses = ['missing', 'untrusted', 'changed', 'ready'] as const
  const entries = statuses.map(status => ({ ...plugin, status }))
  vi.mocked(listPlugins).mockResolvedValue(entries)
  await run('list', '--json')
  expect(JSON.parse(stdout)).toEqual(entries)
  expect(managePlugins).not.toHaveBeenCalled()
  stdout = ''
  await run('uninstall', plugin.name)
  expect(managePlugins).toHaveBeenCalledWith(process.cwd(), 'uninstall', plugin.name, expect.any(Function))
  expect(stdout).toContain('removed')
  expect(ask).not.toHaveBeenCalled()
})

it('prints the verified HTML path without opening a browser', async () => {
  const path = process.cwd() + '/my plugin/index.html'
  vi.mocked(pluginView).mockResolvedValue(path)
  await run('ui', plugin.name)
  expect(pluginView).toHaveBeenCalledWith(process.cwd(), plugin.name)
  expect(stdout.trim()).toBe(path)
  stdout = ''
  await run('ui', plugin.name, '--json')
  expect(JSON.parse(stdout)).toEqual({ path })
  expect(managePlugins).not.toHaveBeenCalled()
})

it('rejects misleading terminal controls in approval metadata', async () => {
  vi.mocked(managePlugins).mockImplementationOnce(async (_root, _operation, _spec, approve) => {
    await approve({ ...plugin, permissions: ['read\napproved'] })
    return []
  })
  await expect(run('update', 'flows', '--trust')).rejects.toMatchObject({ code: 'INVALID_PLUGIN' })
})
