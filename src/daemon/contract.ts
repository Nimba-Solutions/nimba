import { metadataRequest } from '../grounding/query.js'
import type { RetrySettings } from '@db-lyon/flowkit'
import { createHash } from 'node:crypto'
import { NamedScratchSchema } from '../orgs/definitions.js'
import { orgActions } from './org-actions.js'
import { z } from 'zod'
import type { RunOptions } from '../project.js'
import type { OrgRun } from '../orgs/project-orgs.js'
import type { Signals } from '../publisher/install-run.js'

export type CallOptions = RunOptions & OrgRun & Pick<Signals, 'onStep'> & {
  retry?: RetrySettings
  shellInput?: () => Promise<Buffer | null>
  shellOutput?: (output: 'stdout' | 'stderr', data: Buffer) => void
  onStart?: (id: string) => void
  login?: () => Promise<string>
}
const name = z.string().min(1)
const fields = z.record(z.string(), z.unknown())
export const action = z.discriminatedUnion('kind', [
  ...orgActions,
  z.object({ kind: z.literal('recover'), file: name, flags: z.object({
    json: z.boolean().optional(), config: name.optional(), patch: name.optional(), source: name.optional(), verifyScratch: z.boolean().optional(),
  }) }),
  z.object({ kind: z.literal('actions') }),
  z.strictObject({ kind: z.literal('metadata'), request: metadataRequest }),
  z.strictObject({ kind: z.literal('discoverGrounding'), name }),
  z.object({ kind: z.literal('action'), name, action: name, input: fields }),
  z.object({ kind: z.literal('runner'), config: name, options: z.strictObject({ flowName: name, skip: z.array(name).optional(),
    params: fields.optional(), optionsScope: z.enum(['flat', 'step']).optional(), plan: z.boolean().optional(),
    rollback_on_failure: z.boolean().optional(), expandNestedFlows: z.boolean().optional(), expandComposites: z.boolean().optional() }) }),
  z.object({ kind: z.literal('scratch'), name, settings: NamedScratchSchema }),
  z.object({ kind: z.literal('default'), name: name.optional() }),
  z.object({ kind: z.literal('task'), name, config: name, options: fields,
    retry: z.strictObject({
      retries: z.int().nonnegative().optional(), priorAttempts: z.int().nonnegative().optional(),
      retryOn: z.string().optional(), retryWhen: z.boolean(),
      retryDelay: z.union([z.number().nonnegative(), z.literal('callback')]).optional(),
    }).optional() }),
  z.object({ kind: z.literal('flow'), name, config: name, options: z.record(z.string(), fields) }),
  z.object({ kind: z.literal('dependencies'), strategy: name }),
  z.object({ kind: z.literal('publish'), flow: name, version: name, directory: name }),
  z.object({ kind: z.literal('install'), folder: name, org: name, leaveOut: z.array(name).optional() }),
  z.object({ kind: z.literal('settle'), folder: name, org: name, step: name, reason: name, done: z.boolean() }),
  z.object({ kind: z.literal('query'), name, soql: name, tooling: z.boolean().optional() }),
  z.object({ kind: z.literal('username'), name, create: z.boolean().optional() }),
  z.object({ kind: z.literal('create'), name }),
  z.object({ kind: z.literal('delete'), name }),
  z.object({ kind: z.literal('remove'), name, global: z.boolean().optional() }),
  z.object({ kind: z.literal('prune'), includeActive: z.boolean().optional() }),
  z.object({ kind: z.literal('info'), name }),
  z.object({ kind: z.literal('connect'), name, account: name.optional(), global: z.boolean().optional() }),
  z.object({ kind: z.literal('resume'), id: z.string().uuid() }),
  z.strictObject({ kind: z.literal('reconcile'), id: z.uuid(), decision: name }),
])
export type Action = z.infer<typeof action>
export const request = z.strictObject({
  action, org: name.optional(),
  guards: z.array(z.object({ name, order: z.number().optional(), after: z.boolean() })),
  recovery: z.object({ enabled: z.boolean().optional(), mode: z.enum(['repair', 'analyze']).optional() }).optional(),
  customRecovery: z.boolean(),
  hooks: z.array(name),
})
export type Request = z.infer<typeof request>

export function fingerprint(config: unknown) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex')
}
