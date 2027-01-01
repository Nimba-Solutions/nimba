import { AsyncLocalStorage } from 'node:async_hooks'
import { createModelProvider, type LLMProvider } from '@db-lyon/flowkit'
import { recoveryRequestBudget, type recoveryConfig, type RepairHost } from '@db-lyon/flowkit/recovery'
import { NimbaError } from '../errors.js'
import { modelPolicy } from '../policy.js'
import { hide } from '../services/redact.js'
import type { VerificationReport } from './evidence.js'
import { applyEdits, assertHead, assertVisibleEdits, makePatch, modelExcerpts, readApexProject, readExcerpts, type Excerpt } from './patch.js'

export type PluginModel = (config: { model: string; signal: AbortSignal }) => LLMProvider
export const pluginModels = new AsyncLocalStorage<ReadonlyMap<string, PluginModel>>()

export function recoveryProvider(config: ReturnType<typeof recoveryConfig>, signal: AbortSignal): LLMProvider & { readonly requests?: number } {
  const env = process.env
  const apiKey = env.NIMBA_AI_KEY || undefined
  hide(apiKey)
  const { route: { provider: adapter, model, endpoint }, reserve } = modelPolicy(config)
  if (adapter === 'local') throw new NimbaError('RECOVERY_PROVIDER', 'The bundled model requires GitHub Actions. For a local server, use openai-compatible.')
  if (adapter !== 'openai' && adapter !== 'anthropic' && adapter !== 'openai-compatible') {
    const factory = pluginModels.getStore()?.get(adapter)
    if (!factory) throw new NimbaError('RECOVERY_PROVIDER', `No approved plugin provides ${adapter}.`)
    const provider = factory({ model, signal })
    let remaining = recoveryRequestBudget(config)
    return {
      async complete(request) {
        signal.throwIfAborted()
        if (--remaining < 0) throw new NimbaError('RECOVERY_BUDGET', 'Model request budget exhausted.')
        reserve()
        return provider.complete({ ...request, signal: AbortSignal.any([signal, AbortSignal.timeout(1200000),
          ...request.signal ? [request.signal] : []]) })
      },
    } satisfies LLMProvider
  }
  const provider = createModelProvider({ adapter, model, apiKey, endpoint,
    signal, maxRequests: recoveryRequestBudget(config), timeoutMs: 1200000 })
  return { signal, get requests() { return provider.requests }, async complete(request) {
    signal.throwIfAborted()
    reserve()
    return provider.complete(request)
  } } satisfies LLMProvider & { readonly requests: number }
}

export function apex(report: VerificationReport, head: string, source: string, verify: boolean,
  progress?: { diagnosed(summary: string): void, verifying(baseline: boolean): void,
    candidate?(excerpts: Excerpt[], edits: Map<string, string>): void }): RepairHost {
  let excerpts: Excerpt[] = []
  let visible: Excerpt[] = []
  const checked = (candidate: unknown) => {
    assertVisibleEdits(visible, candidate)
    return applyEdits(excerpts, candidate, head)
  }
  return {
    async context(diagnosis) {
      progress?.diagnosed(diagnosis.summary)
      const locations = report.evidence.flatMap(f =>
        diagnosis.evidence.includes(f.id) && f.code === 'DEPLOY_FAILED' && f.location ? [f.location] : [])
      excerpts = await readExcerpts(source, head, locations)
      visible = modelExcerpts(excerpts, locations)
      return { head, excerpts: visible }
    },
    patch(candidate) {
      try {
        const edits = checked(candidate)
        progress?.candidate?.(excerpts, edits)
        return makePatch(head, excerpts, candidate)
      } catch {
        throw new NimbaError('RECOVERY_PROPOSAL',
          'The proposed edit did not match the checked-out Apex source or the reported identifier.')
      }
    },
    identity: candidate => JSON.stringify([head, ...checked(candidate)]),
    verify: verify ? async (candidate, signal) => {
      await assertHead(source, head)
      const files = await readApexProject(source, head)
      const edits = candidate === undefined ? undefined : checked(candidate)
      if (edits) for (const [path, content] of edits) files.set(path, content)
      const { verifyApex } = await import('./verify.js')
      progress?.verifying(candidate === undefined)
      const result = await verifyApex(files, report, signal)
      if (candidate === undefined && result.kind === 'failed' && result.failures.length !== report.evidence.length) {
        return { kind: 'blocked' }
      }
      return result
    } : undefined,
  }
}
