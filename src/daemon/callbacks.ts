import { NimbaError } from '../errors.js'
import type { Logger, TaskRecovery, RetryStopRequest, PlanStep, FlowStepResult } from '@db-lyon/flowkit'
import type { ClientCallbacks, InvocationCallbacks, RunContext } from '@db-lyon/flowkit/daemon'
import type { OrgRequest } from '../salesforce/requests.js'
import type { RequestGuard } from '../salesforce/guards.js'
import type { CallOptions, Request } from './contract.js'
import { recoveryRequests } from '../recovery/task.js'

export function restoreErrors(value: unknown, visited = new WeakSet<object>()) {
  if (!value || typeof value !== 'object' || value instanceof Uint8Array || visited.has(value)) return
  visited.add(value)
  if (value instanceof Error && value.name === 'NimbaError') Object.setPrototypeOf(value, NimbaError.prototype)
  for (const item of Object.values(value)) restoreErrors(item, visited)
}

export function callbacks(options: CallOptions): ClientCallbacks {
  const { logger, progress, confirm, guards, signal, recovery } = options
  // PlanStep identity distinguishes steps that started from skipped steps at the same depth.
  const active = new Map<number, PlanStep>()
  let handler: TaskRecovery | undefined
  return {
    async retryWhen(result, attempt) {
      restoreErrors(result)
      const retry = options.retry
      if (!retry) return { matches: false }
      const matches = retry.retryWhen ? await retry.retryWhen(result, attempt)
        : retry.retryOn === undefined || (result.error?.message ?? '').includes(retry.retryOn)
      return { matches, delay: matches && typeof retry.retryDelay === 'function' ? retry.retryDelay(attempt) : undefined }
    },
    shellInput: () => options.shellInput?.() ?? null,
    shellOutput: (output, data) => options.shellOutput?.(output, data),
    started: id => options.onStart?.(id),
    approve: identity => confirm?.(identity) ?? false,
    login: () => options.login?.(),
    scratch: event => options.scratch?.(event),
    install: (...args: Parameters<NonNullable<CallOptions['onStep']>>) => options.onStep?.(...args),
    recovered: event => recovery && recoveryRequests.get(recovery)?.emit(event),
    async configure(identity) {
      handler = await recovery?.(identity)
      if (handler) return { settings: handler.settings, override: handler.override }
    },
    failure: failure => handler?.onFailure({ ...failure, signal }) ?? 'stop',
    applies: (index: number, request: OrgRequest) => guards?.[index]?.appliesTo?.(request) ?? true,
    async before(index: number, request: OrgRequest) {
      const guard = guards?.[index]
      if (!guard) throw new Error('Missing request guard.')
      await guard.before?.(request)
      return request.meta
    },
    after: (index: number, req, response) => guards?.[index]?.after?.(req, response),
    log(level: 'info' | 'debug' | 'warn' | 'error', bindings: Record<string, unknown>[], parts: unknown[]) {
      if (!logger) return
      const target = bindings.reduce<Logger>((parent, fields) => parent.child(fields), logger)
      target[level](...parts)
    },
    ...progress,
    beforeStep(step: PlanStep, id: number) {
      active.set(id, step)
      return progress?.beforeStep?.(step)
    },
    afterStep(step: PlanStep, result: FlowStepResult, id?: number) {
      restoreErrors(result)
      const started = id === undefined ? undefined : active.get(id)
      if (id !== undefined) active.delete(id)
      return progress?.afterStep?.(started ?? step, result)
    },
  }
}

export function remoteLogger(cb: InvocationCallbacks, bindings: Record<string, unknown>[] = []): Logger {
  const write = (level: string) => (...parts: unknown[]) => cb.notify('log', level, bindings, parts)
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error'),
    child: fields => remoteLogger(cb, [...bindings, fields]) }
}

function remoteGuard(cb: InvocationCallbacks, info: Request['guards'][number], index: number): RequestGuard {
  return {
    name: info.name, order: info.order,
    appliesTo: request => cb.call<boolean>('applies', index, request),
    async before(request) {
      const meta = await cb.call<Map<string, unknown> | undefined>('before', index, request)
      if (!meta) throw new Error('Guard did not return its context.')
      request.meta.clear()
      for (const [name, value] of meta) request.meta.set(name, value)
    },
    after: info.after ? (request, response) => cb.call<import('../salesforce/requests.js').HttpResponse | void>('after', index, request, response) : undefined,
  }
}

export function runOptions(input: Request, ctx: RunContext, cb: InvocationCallbacks): CallOptions {
  const ids = new WeakMap<PlanStep, number>()
  let next = 0
  function serialStep(step: PlanStep) {
    if (typeof step.retryDelay !== 'function') return step
    const { retryDelay, ...fields } = step
    return fields
  }
  async function progress(name: string, ...args: unknown[]) {
    if (input.hooks.includes(name)) await cb.call(name, ...args)
    else cb.notify(name, ...args)
  }
  return {
    org: input.org, logger: remoteLogger(cb), signal: ctx.signal,
    guards: input.guards.map((info, index) => remoteGuard(cb, info, index)),
    confirm: async identity => await cb.call('approve', identity) === true,
    scratch: event => cb.notify('scratch', event),
    onStep: (...args) => cb.notify('install', ...args),
    progress: {
      connected(name, identity) {
        ctx.emit('connected', { kind: identity.kind })
        cb.notify('connected', name, identity)
      },
      async beforeRun(...args) { await progress('beforeRun', ...args) },
      async afterRun(...args) { await progress('afterRun', ...args) },
      async beforeStep(step) {
        ctx.emit('step_started', { step: Number(step.stepNumber) })
        ids.set(step, ++next)
        await progress('beforeStep', serialStep(step), next)
      },
      async afterStep(step, result) {
        ctx.emit('step_finished', { step: Number(step.stepNumber), state: result.skipped ? 'skipped' : result.result?.success ? 'done' : 'failed' })
        await progress('afterStep', serialStep(step), result, ids.get(step))
        ids.delete(step)
      },
      async onStepError(step, ...args) { await progress('onStepError', serialStep(step), ...args) },
      beforeRetry(step, attempt, delay) {
        const args = [serialStep(step), attempt, delay]
        if (input.hooks.includes('beforeRetry')) return cb.call<RetryStopRequest | void>('beforeRetry', ...args)
        cb.notify('beforeRetry', ...args)
      },
    },
  }
}
