import { AsyncLocalStorage } from 'node:async_hooks'
import { PluginRuntime, type PluginContext, type ResolvedPlugin } from '@db-lyon/flowkit/plugins'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { enforce } from '../policy.js'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { pluginFile, projectPlugins, withPlugins } from '../plugins.js'
import { pluginModels, type PluginModel } from '../recovery/host.js'
import type { RequestGuard } from '../salesforce/guards.js'
import { pluginGuards, type Org } from '../salesforce/org.js'
import type { OrgBridge } from './bridge.js'

export type PluginAction = {
  name: string
  effect: 'read' | 'write'
  run(org: Org, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}
export interface NimbaPluginApi extends PluginContext {
  actions: { register(action: PluginAction): void }
  guards: { register(guard: RequestGuard): void }
  models: { register(name: string, factory: PluginModel): void }
}

const active = new AsyncLocalStorage<readonly PluginAction[]>()

export function registerActions(bridge: OrgBridge) {
  for (const action of active.getStore() ?? []) {
    bridge.native({ ...action, input: z.record(z.string(), z.unknown()), output: z.json(),
      run: async (org, args, signal) => z.json().parse(await action.run(org, args, signal)) })
  }
}

class Contributions {
  readonly actions = new Map<string, PluginAction>()
  readonly models = new Map<string, PluginModel>()
  readonly guards: RequestGuard[] = []
  api(context: PluginContext): NimbaPluginApi {
    return {
      ...context,
      actions: { register: action => {
        context.require('actions.register')
        if (!/^[a-z][a-z0-9_]{0,99}$/.test(action.name) || this.actions.has(action.name) ||
          /^(query$|sf_|hosted_)/.test(action.name) || !['read', 'write'].includes(action.effect) || typeof action.run !== 'function') {
          throw new NimbaError('PLUGIN_ACTION', `Invalid or duplicate action in ${context.name}.`)
        }
        this.actions.set(action.name, { name: action.name, effect: action.effect, run: action.run.bind(action) })
      } },
      guards: { register: guard => {
        context.require('guards.register')
        if (!guard.name || typeof guard.before !== 'function' || guard.after) {
          throw new NimbaError('PLUGIN_GUARD', 'Plugin guards require a name and a before hook. They cannot rewrite responses.')
        }
        this.guards.push({ name: context.name + '/' + guard.name, order: 20, appliesTo: guard.appliesTo?.bind(guard), before: guard.before.bind(guard) })
      } },
      models: { register: (name, factory) => {
        context.require('models.register')
        const key = 'plugin:' + name
        if (!/^[a-z][a-z0-9_-]{0,79}$/.test(name) || typeof factory !== 'function' || this.models.has(key)) {
          throw new NimbaError('PLUGIN_MODEL', `Invalid or duplicate model provider in ${context.name}.`)
        }
        this.models.set(key, factory)
      } },
    }
  }
}

function revision(root: string) {
  return ['nimba.yml', pluginFile].map(file => {
    const stat = statSync(join(root, file), { bigint: true, throwIfNoEntry: false })
    return stat && [stat.ino, stat.mtimeNs, stat.size].join('/')
  }).join('|')
}

export class ProjectPlugins {
  private busy = false
  private loaded?: string
  private retiring?: Promise<void>

  idle(root: string) {
    if (this.busy || !this.loaded) return
    try { if (this.loaded === revision(root)) return } catch { /* discard unreadable configuration */ }
    this.loaded = undefined
    this.retiring = this.runtime.close()
    void this.retiring.catch(() => {}) // Surface a cleanup error before accepting more work.
  }
  private readonly runtime = new PluginRuntime(() => new Contributions(), (state, context) => state.api(context))

  async run<T>(root: string, work: () => Promise<T>, remote = false) {
    this.busy = true
    try {
      await this.retiring
      return await this.execute(root, work, remote)
    } finally { this.busy = false }
  }

  private async execute<T>(root: string, work: () => Promise<T>, remote: boolean) {
    const snapshot = revision(root)
    let plugins: ResolvedPlugin[]
    try {
      plugins = await projectPlugins(root)
      if (plugins.some(plugin => plugin.entrypoint)) enforce('plugins')
    }
    catch (error) { await this.close(); throw error }
    if (remote && plugins.some(plugin => plugin.entrypoint)) {
      throw new NimbaError('REMOTE_PLUGIN', 'Remote runs require a project without executable plugins.')
    }
    const state = await this.runtime.refresh(plugins)
    this.loaded = plugins.some(plugin => plugin.entrypoint) ? snapshot : undefined
    return withPlugins(root, plugins, () => active.run([...state.actions.values()], () =>
      pluginGuards.run(state.guards, () => pluginModels.run(state.models, work))))
  }

  async close() { await this.retiring; await this.runtime.close() }
}
