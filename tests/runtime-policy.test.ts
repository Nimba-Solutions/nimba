import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recoveryConfig } from '@db-lyon/flowkit/recovery'
import { changeSettings, settings, withPolicy } from '../src/policy.js'
import { pluginModels, recoveryProvider } from '../src/recovery/host.js'

let home: string
let root: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nimba-runtime-'))
  root = join(home, 'project')
  await mkdir(root)
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home)
  for (const name of ['NIMBA_AI_PROVIDER', 'NIMBA_AI_MODEL', 'NIMBA_AI_ENDPOINT', 'NIMBA_POLICY']) vi.stubEnv(name, undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

function edit(patch: Record<string, unknown>, scope: 'project' | 'user' = 'project') {
  return changeSettings(root, scope, settings(root)[scope], patch, false)
}

it('reports project preferences, enforces user and runner limits and rejects unknown keys atomically', async () => {
  await writeFile(join(root, 'nimba.yml'), 'fix_options: { provider: anthropic, model: example }')
  expect(settings(root).entries.model.source).toBe('manifest')
  edit({ scripts: 'deny', model: { provider: 'openai', model: 'mine' } }, 'user')
  vi.stubEnv('NIMBA_POLICY', '{"maxRequests":2}')
  const result = edit({ scripts: 'allow', maxRequests: 7 })
  expect(result.entries.scripts).toMatchObject({ source: 'user', value: 'deny', ignored: ['project'] })
  expect(result.entries.model.value.model).toBe('mine')
  expect(result.entries.maxRequests.value).toBe(2)
  expect(() => edit({ model: null, extra: 'allow' })).toThrow()
  expect(settings(root)).toEqual(result)
  vi.stubEnv('NIMBA_AI_MODEL', 'session')
  expect(settings(root).entries.model.value.model).toBe('session')
})

it('shares request limits across providers and rechecks data consent before sending', async () => {
  const complete = vi.fn(async () => ({ text: 'response' }))
  const create = () => recoveryProvider(recoveryConfig(), new AbortController().signal)
  edit({ model: { provider: 'plugin:test', model: 'custom' }, maxRequests: 1 })
  await pluginModels.run(new Map([['plugin:test', () => ({ complete })]]), () => withPolicy(root, async () => {
    const first = create()
    await first.complete({})
    await expect(create().complete({})).rejects.toThrow(/budget/)
    edit({ modelData: 'deny', maxRequests: null })
    await expect(first.complete({})).rejects.toThrow(/modelData denied/)
    expect(create).toThrow(/modelData denied/)
    edit({ modelData: null, model: null })
    await expect(first.complete({})).rejects.toThrow(/model changed/)
    expect(complete).toHaveBeenCalledTimes(1)
  }))
})
