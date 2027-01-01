import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Project, RunOptions } from '../project.js'
import { defaultPolicy, stopWhenCancelled, writePolicy } from '../salesforce/guards.js'
import { registerActions } from './plugins.js'
import { OrgBridge } from './bridge.js'
import { groundingConfig } from '../salesforce/grounding.js'

const name = z.string().regex(/^[a-z][a-z0-9_]{0,99}$/)
const base = { name, effect: z.enum(['read', 'write']) }
const settings = z.strictObject({
  metadataGrounding: groundingConfig.optional(),
  actions: z.array(z.discriminatedUnion('transport', [
    z.strictObject({ ...base, transport: z.literal('sf'), executable: z.string(), command: z.array(z.string()),
      flags: z.record(name, z.strictObject({ flag: z.string(), choices: z.array(z.string().min(1)).min(1) })).default({}) }),
    z.strictObject({ ...base, transport: z.literal('hosted'), path: z.string(), tool: z.string(),
      parameters: z.record(name, z.enum(['string', 'boolean', 'integer'])).default({}) }),
  ])).default([]),
})

export function bridgeConfigPath(directory: string): string {
  const hash = createHash('sha256').update(realpathSync.native(directory)).digest('hex')
  return join(homedir(), '.nimba', 'bridge', hash + '.json')
}

function outside(root: string, file: string) {
  const path = relative(root, file)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) {
    throw new NimbaError('BRIDGE_CONFIG', 'Keep the bridge settings and Salesforce CLI outside the project.')
  }
}

async function declarations(directory: string) {
  const path = bridgeConfigPath(directory)
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return { actions: [], metadataGrounding: undefined }
  const root = await realpath(directory)
  outside(root, await realpath(path))
  const trustedOwner = !process.getuid || info.uid === process.getuid() || info.uid === 0
  if (!info.isFile() || info.nlink !== 1 || !trustedOwner || info.size > 65536 || (process.platform !== 'win32' && (info.mode & 0o022))) {
    throw new NimbaError('BRIDGE_CONFIG', 'Use a private bridge settings file of at most 64 KiB.')
  }
  const { actions, metadataGrounding } = await readFile(path, 'utf8').then(text => settings.parse(JSON.parse(text))).catch(() => {
    throw new NimbaError('BRIDGE_CONFIG', 'Check the action declarations in the bridge settings file.')
  })
  for (const spec of actions) {
    if (spec.transport !== 'sf') continue
    if (!isAbsolute(spec.executable)) throw new NimbaError('BRIDGE_CONFIG', 'Specify an absolute Salesforce CLI path.')
    spec.executable = await realpath(spec.executable)
    outside(root, spec.executable)
  }
  return { actions, metadataGrounding }
}

export async function loadBridge(project: Pick<Project, 'directory' | 'config'> | undefined, options: RunOptions = {}) {
  const policy = writePolicy({ ...defaultPolicy, ...project?.config.writes }, options.confirm ?? (async () => false))
  const cancel = stopWhenCancelled(options.signal)
  const bridge = new OrgBridge([
    { name: cancel.name, order: cancel.order, before: cancel.before },
    { name: policy.name, order: policy.order, appliesTo: policy.appliesTo, before: policy.before },
  ], [cancel, policy, ...options.guards ?? []])
  if (!project) return bridge
  registerActions(bridge)
  const { actions, metadataGrounding } = await declarations(project.directory)
  if (metadataGrounding) bridge.grounding(project.directory, bridgeConfigPath(project.directory) + '.oauth.json', metadataGrounding)
  for (const spec of actions) {
    if (spec.transport === 'sf') {
      const flags = Object.entries(spec.flags)
      bridge.sf({ ...spec, flags: Object.fromEntries(flags.map(([name, { flag }]) => [name, flag])),
        input: z.strictObject(Object.fromEntries(flags.map(([key, { choices }]) => [key, z.enum(choices)]))),
        output: z.json() })
    } else {
      const types = { string: z.string().max(4096), boolean: z.boolean(), integer: z.int() }
      bridge.hosted({ ...spec, input: z.strictObject(Object.fromEntries(
        Object.entries(spec.parameters).map(([key, type]) => [key, types[type]]))), output: z.json() })
    }
  }
  return bridge
}
