import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { recoveryConfig, recoveryRequestBudget } from '@db-lyon/flowkit/recovery'
import { ProjectPlugins } from '../src/daemon/plugins.js'
import { withPlugins } from '../src/plugins.js'
import { recoveryProvider } from '../src/recovery/host.js'
import { pluginGuards } from '../src/salesforce/org.js'
import { expect, it, vi } from 'vitest'
import { localOrg, records } from './server.js'

it('loads a trusted plugin once per revision and retires its actions on removal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-plugin-'))
  const cwd = join(home, 'project')
  const plugin = join(home, 'fixture')
  const server = await localOrg(({ path, soql }) => {
    if (soql) return records({ Id: '00D000000000001', IsSandbox: false, TrialExpirationDate: null, NamespacePrefix: null })
    if (path === '/services/data') return [{ version: '64.0' }]
    return { preferred_username: 'admin@example.com', organization_id: '00D000000000001', user_id: '005000000000001' }
  })
  const env = { ...getDefaultEnvironment(), HOME: home, USERPROFILE: home, SF_ORG_INSTANCE_URL: server.org.connection.instanceUrl }
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath,
    [resolve('dist/cli/index.js'), ...args], { cwd, env, windowsHide: true })).stdout
  const events = () => readFile(join(home, 'events'), 'utf8')
  try {
    await mkdir(cwd)
    await writeFile(join(cwd, 'nimba.yml'), 'tasks: {}\n')
    await cp(resolve('examples/plugins/org-inspector'), plugin, { recursive: true })
    const main = join(plugin, 'main.mjs')
    const code = (await readFile(main, 'utf8')).replace('activate(api) {', `activate(api) {
      const log = value => appendFileSync(join(process.env.HOME, 'events'), value)
      log('+')
      api.onDispose(() => log('-'))`)
    const source = "import { appendFileSync } from 'node:fs'; import { join } from 'node:path'\n" + code
    await writeFile(main, source)
    await expect(cli('plugin', 'install', plugin)).rejects.toThrow(/trust/i)
    expect(await readFile(join(cwd, 'nimba.yml'), 'utf8')).toBe('tasks: {}\n')
    await cli('plugin', 'install', plugin, '--trust')
    expect(await cli('plugin', 'list')).toContain('actions.register')
    await cli('settings', 'set', 'plugins', 'deny')
    await expect(cli('action', 'list')).rejects.toThrow(/plugins denied/)
    await cli('settings', 'reset', 'plugins')
    await expect(events()).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await cli('flow', 'run', 'inspector_intro', '--json')).toContain('org_summary')
    expect(await cli('action', 'list')).toContain('org_summary')
    expect(JSON.parse(await cli('action', 'run', 'org_summary', '--org', '00D000000000001!token')))
      .toMatchObject({ kind: 'production', namespace: null })
    expect(await events()).toBe('+')
    const manifest = join(plugin, 'nimba.plugin.yml')
    await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('[actions.register]', '[actions.register, guards.register]'))
    await writeFile(main, source.replace('org_summary', 'inspect_org')
      .replace('api.actions.register', `api.guards.register({
        name: 'block', before() { throw Error('Inspector blocked this request') }
      })
      api.actions.register`)
      .replace('return { kind:', "await org.connection.query('SELECT Id FROM Account'); return { kind:"))
    await expect(cli('plugin', 'update', plugin)).rejects.toThrow(/trust/i)
    await cli('plugin', 'update', plugin, '--trust')
    expect(await cli('action', 'list')).toContain('inspect_org')
    await expect(cli('action', 'run', 'inspect_org', '--org', '00D000000000001!token'))
      .rejects.toThrow(/Inspector blocked this request/)
    expect(server.received.some(request => request.soql?.includes('FROM Account'))).toBe(false)
    expect(await events()).toBe('+-+')
    const { path } = JSON.parse(await cli('plugin', 'ui', 'org-inspector', '--json'))
    await writeFile(join(dirname(path), 'main.mjs'), 'throw Error("unexpected execution")')
    await expect(cli('action', 'list')).rejects.toThrow(/integrity mismatch/i)
    expect(await events()).toBe('+-+-')
    await cli('plugin', 'uninstall', 'org-inspector')
    expect(await cli('action', 'list')).not.toContain('inspect_org')
  } finally {
    await cli('daemon', 'stop').catch(() => {})
    await server.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}, 120_000)

it('scopes model and guard registrations to authorized local work and enforces the model budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-plugin-scope-'))
  const host = new ProjectPlugins()
  const entrypoint = join(directory, 'plugin.mjs')
  const plugin = { name: 'example', version: '1.0.0', directory, entrypoint, integrity: 'test', tasks: {}, flows: {},
    ui: undefined, permissions: ['daemon', 'models.register', 'guards.register'] }
  const config = recoveryConfig('fix: true\nfix_options: {provider: "plugin:team", model: custom}')
  const controller = new AbortController()
  const provider = () => recoveryProvider(config, controller.signal)
  try {
    vi.stubEnv('NIMBA_AI_PROVIDER', undefined)
    vi.stubEnv('NIMBA_AI_MODEL', undefined)
    vi.stubEnv('NIMBA_AI_ENDPOINT', undefined)
    await writeFile(entrypoint, `export function activate(api) {
      api.guards.register({ name: 'limit', before() { throw Error('blocked') } })
      api.models.register('team', ({model}) => ({ async complete({signal}) {
        signal.throwIfAborted()
        return {text: model}
      } }))
    }`)
    const work = vi.fn(async () => {})
    await withPlugins(directory, [plugin], async () => {
      await expect(host.run(directory, work, true)).rejects.toThrow(/Remote/)
      await host.run(directory, async () => {
        expect(pluginGuards.getStore()?.map(g => g.name)).toEqual(['example/limit'])
        const client = provider()
        for (let i = 0; i < recoveryRequestBudget(config); i++) {
          expect(await client.complete({ prompt: 'test' })).toEqual({ text: 'custom' })
        }
        await expect(client.complete({})).rejects.toThrow(/budget/)
        controller.abort()
        await expect(client.complete({})).rejects.toThrow(/abort/i)
      })
    })
    expect(pluginGuards.getStore()).toBeUndefined()
    expect(provider).toThrow(/No approved plugin/)
    await withPlugins(directory, [{ ...plugin, permissions: ['daemon'] }], async () => {
      await expect(host.run(directory, work)).rejects.toThrow(/guards.register/)
    })
    expect(work).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    await host.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})
