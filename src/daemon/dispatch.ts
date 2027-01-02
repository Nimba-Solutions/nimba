import { checkScope } from '../grounding/query.js'
import { metadata } from '../grounding/catalog.js'
import { recoverReport } from '../recovery/command.js'
import { checkCiTarget, verifyCiResult } from './package-hub.js'
import { bridgeConfigPath, loadBridge } from './bridge-config.js'
import { NimbaError } from '../errors.js'
import { orgAction } from './org-actions.js'
import { existsSync } from 'node:fs'
import type { TaskRecovery } from '@db-lyon/flowkit'
import type { InvocationCallbacks, RunContext } from '@db-lyon/flowkit/daemon'
import { ProjectOrgs } from '../orgs/project-orgs.js'
import { Project } from '../project.js'
import { taskRecovery } from '../recovery/task.js'
import { installRelease, settleStep } from '../releases.js'
import type { SalesforceJobs } from '../salesforce/jobs.js'
import { hide, redact } from '../services/redact.js'
import { request, fingerprint } from './contract.js'
import { runOptions } from './callbacks.js'

async function workspace() {
  const project = existsSync('nimba.yml') ? await Project.load() : undefined
  return { project, orgs: project?.orgs ?? new ProjectOrgs(undefined, new Map()) }
}

export async function dispatch(raw: unknown, ctx: RunContext, cb: InvocationCallbacks, jobs: SalesforceJobs) {
  const input = request.parse(raw)
  const a = input.action
  hide(process.env.NIMBA_AI_KEY)
  cb.notify('started', ctx.id)
  const label = (a.kind === 'flow' || a.kind === 'task') && /^[a-zA-Z_][\w-]{0,99}$/.test(a.name)
    && !/00D[a-z\d]{12}/i.test(a.name) && redact(a.name) === a.name ? a.kind + ' ' + a.name : a.kind
  ctx.label(label)
  const run = runOptions(input, ctx, cb)
  switch (a.kind) {
    case 'metadata': {
      checkScope(a.request)
      if (!('org' in a.request && a.request.org)) return metadata(process.cwd(), a.request, undefined, ctx.signal, run.logger)
      const { project, orgs } = await workspace()
      const bridge = await loadBridge(project, run)
      const org = await bridge.connect(await orgs.username(a.request.org, { create: false }))
      return metadata(process.cwd(), a.request, org, ctx.signal)
    }
    case 'recover': return recoverReport(a.file, a.flags, ctx.signal)
    case 'details':
    case 'browser':
    case 'shell': return orgAction(a, ctx, cb)
    case 'resume': return jobs.resume(a.id)
    case 'reconcile': return jobs.reconcile(a.id, a.decision)
    case 'install': {
      const result = await installRelease(a.folder, { ...run, org: a.org, leaveOut: a.leaveOut })
      if (result.state !== 'done') ctx.fail()
      return result
    }
    case 'settle': return settleStep(a.folder, a)
  }
  const { project, orgs } = await workspace()
  switch (a.kind) {
    case 'default': return orgs.setDefault(a.name)
    case 'scratch': return orgs.scratch(a.name, a.settings)
    case 'create': return orgs.create(a.name, run)
    case 'delete': return orgs.delete(a.name, run)
    case 'username': return orgs.username(a.name, { ...run, create: a.create })
    case 'info': return orgs.info(a.name)
    case 'remove': return orgs.remove(a.name, { ...run, global: a.global })
    case 'connect': return orgs.connect(a.name, a.account ?? (() => cb.call<string>('login')), { global: a.global })
    case 'prune': {
      const result = await orgs.prune({ ...run, includeActive: a.includeActive })
      if (result.failed.length) ctx.fail()
      return result
    }
    case 'actions': return (await loadBridge(project, run)).list()
    case 'discoverGrounding':
    case 'action':
    case 'query': {
      const bridge = await loadBridge(project, run)
      const org = await bridge.connect(await orgs.username(a.name, { create: false }))
      if (a.kind === 'discoverGrounding') {
        if (!project) throw new NimbaError('PROJECT_REQUIRED', 'Run nimba init in the project first.')
        return org.discoverGrounding(project.directory, bridgeConfigPath(project.directory) + '.oauth.json', ctx.signal)
      }
      return a.kind === 'query' ? bridge.invoke(org, 'query', { soql: a.soql, tooling: a.tooling }, ctx.signal)
        : bridge.invoke(org, a.action, a.input, ctx.signal)
    }
  }
  if (!project) throw new Error('Run this command in a project containing nimba.yml.')
  if (a.kind === 'publish') return project.publish(a.flow, a.version, a.directory, run.logger)
  if (a.kind === 'dependencies') return project.dependencies(a.strategy, run.logger)
  if (fingerprint(project.config) !== a.config) {
    throw new NimbaError('PROJECT_CHANGED', 'The project changed after loading. Review it before starting again.')
  }
  const flow = a.kind === 'runner' ? a.options.flowName : a.kind === 'flow' ? a.name : undefined
  if (flow) checkCiTarget(project, flow, run.org ?? orgs.default,
    a.kind === 'runner' ? a.options.params as Record<string, Record<string, unknown>> : a.kind === 'flow' ? a.options : undefined)
  const retry = a.kind === 'task' ? a.retry : undefined
  // Flowkit asks the async predicate before reading the synchronous delay.
  let nextDelay: number | undefined
  if (input.recovery) run.recovery = taskRecovery(project, input.recovery, event => {
    ctx.emit('recovery', { phase: event.phase, attempt: event.attempt })
    cb.notify('recovered', event)
  })
  if (input.customRecovery) run.recovery = async identity => {
    const handler = await cb.call<Pick<TaskRecovery, 'settings' | 'override'> | undefined>('configure', identity)
    return handler && { ...handler, onFailure: ({ signal, ...failure }) => cb.call<'retry' | 'stop'>('failure', failure) }
  }
  const result = a.kind === 'runner' ? await (await project.runner(run)).run(a.options)
    : a.kind === 'flow' ? await project.runFlow(a.name, a.options, run) : await project.runTask(a.name, a.options, run, retry && {
      ...retry, retryWhen: retry.retryWhen || retry.retryDelay === 'callback' ? async (result, attempt) => {
        const answer = await cb.call<{ matches: boolean; delay?: number }>('retryWhen', result, attempt)
        nextDelay = answer.delay
        return answer.matches
      } : undefined,
      retryDelay: retry.retryDelay === 'callback' ? () => nextDelay! : retry.retryDelay,
    })
  if (!result.success) ctx.fail()
  else if (flow && 'steps' in result) verifyCiResult(flow, result.steps)
  return result
}
