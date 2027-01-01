import { checkCiTarget, verifyCiResult } from './package-hub.js'
import { verifyDelegate } from './access.js'
import { assertRevision } from './revision.js'
import { runWorker, type RunContext, type WorkerContext } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { OrgName } from '../orgs/definitions.js'
import { Project, type RunOptions } from '../project.js'
import { hide, redact } from '../services/redact.js'
import { configuration, deploymentReview } from './repair.js'

export const startFields = {
  kind: z.enum(['flow', 'task']),
  name: z.string().regex(/^[A-Za-z_][\w-]{0,99}$/),
  org: OrgName.max(128).optional(),
  sessionId: z.uuid().optional(), turnId: z.uuid().optional(),
}
function paired({ sessionId, turnId }: { sessionId?: string; turnId?: string }) {
  return !!sessionId === !!turnId
}
export const startRequest = z.strictObject(startFields).refine(paired, 'Supply both sessionId and turnId.')
export const daemonRequest = z.strictObject({ ...startFields, remoteRevision: z.string().min(40).optional() }).refine(paired)

const codes = new Set(['JOB_PENDING', 'POLICY_DENIED', 'WRITE_DENIED', 'WRITE_DECLINED', 'ORG_NOT_CREATED', 'ORG_REQUIRED', 'FOREGROUND_REQUIRED',
  'DEPLOY_FAILED', 'TESTS_FAILED', 'INVALID_OPTIONS', 'NO_PACKAGE_DIRECTORY', 'PATH_NOT_FOUND', 'NOTHING_TO_DEPLOY'])

export async function execute(input: unknown, ctx: RunContext, root = process.cwd(), journal?: string) {
  if (!ctx.actor || ctx.actor === 'owner') return runBackground(input, ctx, root)
  if (!journal || !ctx.binding || !ctx.assertActive) throw new Error('Missing worker authority.')
  const keys = ['PATH', 'SystemRoot', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
    'NIMBA_ENV', 'NIMBA_POLICY', 'SF_ORG_CAPITALIZE_RECORD_TYPES']
  const env = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  // Never let a nested SDK call discover the owner's daemon.
  env.NIMBA_SESSION_FILE = ''
  env.SF_DISABLE_LOG_FILE = 'true'
  await runWorker(new URL('./worker.js', import.meta.url), { input: startRequest.parse(input), journal }, ctx,
    { cwd: root, env, timeoutMs: 60 * 60 * 1000 })
}

export async function runBackground(input: unknown, ctx: RunContext | WorkerContext, root: string) {
  try {
    const { kind, name, org, remoteRevision } = daemonRequest.parse(input)
    const delegated = !!ctx.actor && ctx.actor !== 'owner'
    async function checkpoint() {
      if (!('checkpoint' in ctx)) throw new Error('Missing worker authority.')
      await ctx.checkpoint()
    }
    if (delegated) await checkpoint()
    const target = delegated ? await verifyDelegate(root, ctx, org) : undefined
    if (remoteRevision) await assertRevision(root, remoteRevision)
    hide(process.env.NIMBA_AI_KEY)
    const config = await configuration(root)
    const project = await Project.load(root, { background: true })
    if (delegated) await verifyDelegate(root, ctx, org)
    if (config !== await configuration(project.directory)) throw new Error()
    if (!Object.hasOwn(kind === 'task' ? project.config.tasks : project.config.flows, name)) throw new Error()
    ctx.label(redact(name) === name && !/00D[a-z\d]{12}/i.test(name) ? kind + ' ' + name : kind)
    const review = deploymentReview(ctx, project, config)
    const run: RunOptions = {
      org, signal: ctx.signal,
      guards: delegated ? [{ name: 'delegated-access', order: 1, async before(request) {
        if (!target || request.org.kind !== 'scratch' || target.orgId.slice(0, 15) !== request.org.orgId.slice(0, 15)) throw new Error('Unapproved org.')
        if (request.writes) await verifyDelegate(root, ctx, org)
        await checkpoint()
      } }] : remoteRevision ? [{ name: 'pinned-revision', order: 2, appliesTo: request => request.writes,
        before: () => assertRevision(root, remoteRevision) }] : [],
      progress: {
        connected(_name, { kind, orgId, username }) {
          if (delegated && (!target || kind !== 'scratch' || target.orgId.slice(0, 15) !== orgId.slice(0, 15) ||
            target.username !== username)) throw new Error('Unapproved org.')
          if (remoteRevision && kind !== 'scratch') throw new Error('Remote execution requires a scratch org.')
          ctx.emit('connected', { kind })
        },
        async beforeStep({ stepNumber, name, type }) {
          if (delegated) await checkpoint()
          else if (type === 'task') await review.capture(name)
          ctx.emit('step_started', { step: Number(stepNumber) })
        },
        async afterStep({ stepNumber }, { result, skipped }) {
          ctx.emit('step_finished', { step: Number(stepNumber), state: skipped ? 'skipped' : result?.success ? 'done' : 'failed' })
        },
      },
      recovery: remoteRevision || delegated ? undefined : identity => ({
        settings: project.config.fix_options, override: { enabled: true },
        onFailure: failure => review.onFailure(identity?.kind === 'scratch', failure),
      }),
    }
    if (remoteRevision) await assertRevision(root, remoteRevision)
    if (kind === 'flow') checkCiTarget(project, name, delegated ? org : org ?? project.orgs.default)
    // A delegated run without a target must never acquire the project's default org.
    const runner = delegated ? await project.runner(run) : undefined
    if (delegated) await checkpoint()
    const result = kind === 'task'
      ? await (runner ? runner.runTask(name, {}) : project.runTask(name, {}, run))
      : await (runner ? runner.run({ flowName: name }) : project.runFlow(name, {}, run))
    if (!result.success) throw result.error
    if (kind === 'flow' && 'steps' in result) verifyCiResult(name, result.steps)
  } catch (error) {
    if (!ctx.signal.aborted) ctx.emit('failure', { code: error instanceof NimbaError && codes.has(error.code) ? error.code : 'RUN_FAILED' })
    throw new NimbaError('RUN_FAILED', 'The background run failed.')
  }
}
