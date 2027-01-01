import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describePlugin, installPlugin, PluginCatalog, searchPluginPackages, type Approval, type ResolvedPlugin } from '@db-lyon/flowkit/plugins'
import { loadRawYaml } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from './errors.js'
import { standardFlows } from './import/index.js'
import { builtInTasks } from './tasks/index.js'

export const pluginFile = 'nimba-plugins.lock'
const loaded = new AsyncLocalStorage<{ root: string; plugins: ResolvedPlugin[] }>()
const entries = z.object({
  tasks: z.record(z.string(), z.unknown()).default({}),
  flows: z.record(z.string(), z.unknown()).default({}),
})

function validate(project: string, plugins: readonly ResolvedPlugin[]) {
  if (!plugins.length) return
  const standard = entries.parse(loadRawYaml(join(import.meta.dirname, 'library.yml')))
  const own = entries.parse(loadRawYaml(project))
  for (const kind of ['tasks', 'flows'] as const) {
    const names = new Set([...Object.keys(standard[kind]), ...Object.keys(own[kind]),
      ...kind === 'flows' ? Object.keys(standardFlows().flows) : []])
    for (const plugin of plugins) {
      for (const key of Object.keys(plugin[kind])) {
        if (names.has(key)) throw new NimbaError('PLUGIN_CONFLICT', `${plugin.name} duplicates ${kind} entry ${key}.`)
        names.add(key)
      }
    }
  }
  for (const plugin of plugins) {
    for (const [key, task] of Object.entries(plugin.tasks)) {
      if (!task.class_path || !Object.hasOwn(builtInTasks, task.class_path)) {
        throw new NimbaError('PLUGIN_TASK', `Use a built-in Nimba class for ${plugin.name} task ${key}.`)
      }
    }
  }
}

const host = {
  manifest: 'nimba.plugin.yml', api: '1.0.0',
  permissions: ['actions.register', 'guards.register', 'models.register', 'services'],
}

export async function searchPlugins(query: string) {
  try { return await searchPluginPackages('nimba-plugin', query) }
  catch { throw new NimbaError('PLUGIN_SEARCH', 'Could not search npm. Check the search terms and your connection.') }
}

/** Resolve with the installer's checks, outside the cache and project trust store. */
export async function inspectPlugin(spec: string) {
  const cache = await mkdtemp(join(tmpdir(), 'nimba-inspection-'))
  try {
    const { directory, name, version, integrity } = await installPlugin(cache, spec)
    const plugin = describePlugin(host, directory, { name, version, integrity })
    return {
      name, version, integrity, permissions: plugin.permissions, daemon: Boolean(plugin.entrypoint),
      ui: Boolean(plugin.ui), tasks: Object.keys(plugin.tasks), flows: Object.keys(plugin.flows),
    }
  } catch {
    throw new NimbaError('PLUGIN_INSPECT', 'Could not verify the plugin. Check the package, its dependencies and nimba.plugin.yml.')
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
}

function catalog(root: string) {
  // Match daemon discovery even when the CLI starts in a Windows short path.
  root = realpathSync.native(root)
  const project = join(root, 'nimba.yml')
  return new PluginCatalog({
    project, lockfile: join(root, pluginFile), storage: join(homedir(), '.nimba', 'plugins'),
    ...host,
    validate: plugins => validate(project, plugins),
  })
}

export async function managePlugins(root: string, operation: 'install' | 'update' | 'uninstall', spec: string | undefined, approve: Approval) {
  if (!existsSync(join(root, 'nimba.yml'))) throw new NimbaError('PROJECT_REQUIRED', 'Run this command in a folder containing nimba.yml.')
  return catalog(root).manage(operation, spec, approve)
}

export function listPlugins(root: string) {
  return catalog(root).list()
}

export async function pluginView(root: string, name: string) {
  const plugin = (await projectPlugins(root)).find(p => p.name === name)
  if (!plugin?.ui) throw new NimbaError('PLUGIN_UI', `No page is available for ${name}.`)
  return plugin.ui
}

export async function projectPlugins(root: string) {
  const current = loaded.getStore()
  if (current && current.root === realpathSync.native(root)) return current.plugins
  if (!existsSync(join(root, 'nimba.yml'))) return []
  try { return await catalog(root).load() }
  catch (error) {
    throw new NimbaError('PLUGIN_LOAD', `${error instanceof Error ? error.message : 'Plugin unavailable.'} Check nimba plugin list and run nimba plugin install.`, { cause: error })
  }
}

export function withPlugins<T>(root: string, plugins: ResolvedPlugin[], work: () => Promise<T>) {
  return loaded.run({ root: realpathSync.native(root), plugins }, work)
}
