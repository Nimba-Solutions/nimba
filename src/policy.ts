import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, ollamaEmbedder } from '@db-lyon/flowkit'
import { resolveRecoveryModel } from '@db-lyon/flowkit/recovery'
import { patchSettings, resolveSettings, setting, SettingsStore, type SettingsScope } from '@db-lyon/flowkit/settings'
import { z } from 'zod'
import { NimbaError } from './errors.js'

const sources = ['user', 'project', 'policy']
const access = (description: string) => setting({
  schema: z.enum(['allow', 'deny']), default: 'allow', description, sources,
  restriction: value => value === 'deny' ? 1 : 0,
})
const defaults = { provider: 'openai', model: 'gpt-4.1-mini' }
const field = z.string().trim().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
const route = z.strictObject({ provider: field, model: field, endpoint: field.optional() })
  .transform(value => resolveRecoveryModel({}, value, defaults))
const rules = {
  scripts: access('Run project code, shell commands and external tools.'),
  plugins: access('Activate approved daemon plugins.'),
  apex: access('Run anonymous Apex.'),
  modelData: access('Send automatic fix and semantic search requests to model providers.'),
  metadataCache: access('Save parsed local metadata in your private Nimba directory.'),
  embeddingModel: setting({ schema: z.string().refine(name => {
    try { ollamaEmbedder(name); return true } catch { return false }
  }, 'Choose an installed local Ollama model by name and optional tag.').nullable(),
    default: null, sources: ['project', 'user'], description: 'Local Ollama model for semantic metadata search.' }),
  maxRequests: setting({ schema: z.int().positive().nullable(), default: null,
    restriction: count => count === null ? -Infinity : -count, sources,
    description: 'Model request cap across providers in one run. The built-in budget always applies.' }),
  model: setting<ReturnType<typeof resolveRecoveryModel>>({ schema: route, default: resolveRecoveryModel({}, {}, defaults), sources: ['manifest', 'user', 'project', 'environment'],
    description: 'Model for automatic fixes.' }),
}

type Choice = Parameters<typeof resolveRecoveryModel>[0]
type Values = Record<string, unknown>
const active = new AsyncLocalStorage<{ root: string; used: number }>()
const directory = () => join(homedir(), '.nimba', 'settings')

function resolve(user: Values, project: Values, choice: Choice = {}, model = false) {
  const layers: Record<string, unknown> = { user, project }
  if (process.env.NIMBA_POLICY !== undefined) {
    try { layers.policy = JSON.parse(process.env.NIMBA_POLICY) }
    catch { throw new NimbaError('INVALID_POLICY', 'NIMBA_POLICY requires a JSON object.') }
  }
  if (model) {
    const env = process.env
    if (choice.provider || choice.model || choice.endpoint) {
      layers.manifest = { model: resolveRecoveryModel(choice, {}, defaults) }
    }
    if (env.NIMBA_AI_PROVIDER || env.NIMBA_AI_MODEL || env.NIMBA_AI_ENDPOINT) {
      const base = resolveSettings(rules, layers).model.value
      layers.environment = { model: resolveRecoveryModel(base, {
        provider: env.NIMBA_AI_PROVIDER, model: env.NIMBA_AI_MODEL, endpoint: env.NIMBA_AI_ENDPOINT,
      }, defaults) }
    }
  }
  return resolveSettings(rules, layers)
}

function manifest(root: string) {
  if (!existsSync(join(root, 'nimba.yml'))) return {}
  const schema = z.object({ fix_options: z.object({
    provider: z.string().optional(), model: z.string().optional(), endpoint: z.string().optional(),
  }).optional() })
  return loadConfig({ filename: 'nimba.yml', schema, configDir: root, envVar: 'NIMBA_ENV' }).config.fix_options ?? {}
}

function snapshot(root: string, change?: { scope: SettingsScope; revision: string; patch: Values; preview: boolean }) {
  const store = new SettingsStore(directory(), root)
  const saved = { user: store.read('user'), project: store.read('project') }
  if (change) {
    const selected = saved[change.scope]
    if (selected.revision !== change.revision) throw new NimbaError('SETTINGS_CHANGED', 'Settings changed. Read them again before saving.')
    selected.values = patchSettings(rules, change.scope, selected.values, change.patch)
  }
  const entries = resolve(saved.user.values, saved.project.values, manifest(root), true)
  if (change && !change.preview) saved[change.scope] = store.write(change.scope, change.revision, saved[change.scope].values)
  return { user: saved.user.revision, project: saved.project.revision, entries }
}

export function settings(root: string) { return snapshot(root) }
export function changeSettings(root: string, scope: SettingsScope, revision: string, patch: Values, preview: boolean) {
  return snapshot(root, { scope, revision, patch, preview })
}

function current(choice?: Choice, folder?: string) {
  const root = active.getStore()?.root ?? folder ?? process.cwd()
  if (!lstatSync(directory(), { throwIfNoEntry: false })) return resolve({}, {}, choice, !!choice)
  const store = new SettingsStore(directory(), root)
  return resolve(store.read('user').values, store.read('project').values, choice, !!choice)
}

export function withPolicy<T>(root: string, work: () => T) {
  return active.run({ root, used: 0 }, () => {
    current()
    return work()
  })
}

export function enforce(name: 'scripts' | 'apex' | 'plugins' | 'modelData', folder?: string) {
  const decision = current(undefined, folder)[name]
  if (decision.value === 'deny') throw new NimbaError('POLICY_DENIED', `${name} denied by ${decision.source}. Check nimba settings list ${name}.`)
}

export function metadataSettings(folder: string) {
  const settings = current(undefined, folder)
  return { persist: settings.metadataCache.value === 'allow', model: settings.embeddingModel.value }
}

export function modelPolicy(config: Choice) {
  enforce('modelData')
  const route = current(config).model.value
  const run = active.getStore() ?? { used: 0 }
  return {
    route,
    reserve() {
      enforce('modelData')
      const { model, maxRequests } = current(config)
      if (JSON.stringify(model.value) !== JSON.stringify(route)) throw new NimbaError('MODEL_CHANGED', 'The model changed. Restart recovery.')
      if (maxRequests.value !== null && run.used >= maxRequests.value) throw new NimbaError('RECOVERY_BUDGET', 'Model request budget exhausted.')
      run.used++
    },
  }
}
