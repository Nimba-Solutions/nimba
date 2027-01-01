import { open } from 'node:fs/promises'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { redact } from '../services/redact.js'

const safe = (pattern: RegExp) => z.string().regex(pattern).refine(value =>
  redact(value) === value && !/00D[a-z\d]{12}/i.test(value) && !/[\r\n]/.test(value))
// A Git object ID can contain 00d by chance. Keep the org ID filter on evidence fields.
const sha = z.string().length(40).regex(/^[0-9a-f]+$/).refine(value => redact(value) === value)
const id = safe(/^E([1-9]|[12]\d|3[0-2])$/)
const execution = {
  id, phase: z.literal('execution'), step: safe(/^\d{1,6}(?:\/\d{1,6}){0,11}$/),
  task: z.enum(['deploy', 'deploy_pre', 'deploy_post', 'update_dependencies', 'run_tests', 'unschedule_apex',
    'uninstall_packaged_incremental', 'snapshot_changes', 'update_admin_profile']).optional(),
}
const location = z.strictObject({
  path: safe(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/).refine(s => s.length <= 512),
  line: z.int().positive().max(10_000_000).optional(),
})
const fact = z.union([
  z.strictObject({ ...execution, code: z.literal('DEPLOY_FAILED'), location: location.optional(),
    component: safe(/^[A-Za-z]\w{0,79}(?:\.[A-Za-z]\w{0,79}){0,3}$/).optional(),
    missingSymbol: safe(/^[A-Za-z]\w{0,79}$/).optional() }),
  z.strictObject({ ...execution, code: z.literal('TESTS_FAILED'), test: safe(/^[A-Za-z]\w{0,79}\.[A-Za-z]\w{0,79}$/).optional() }),
  z.strictObject({ ...execution, code: z.literal('TASK_FAILED') }),
  z.strictObject({ id, phase: z.literal('setup'), code: z.enum(['PREPARE_FAILED', 'SCRATCH_CREATE_FAILED']) }),
  z.strictObject({ id, phase: z.literal('cleanup'), code: z.literal('SCRATCH_DELETE_FAILED') }),
])

const failure = z.strictObject({
  version: z.literal(1), flow: z.literal('ci_validate_source'),
  outcome: z.enum(['failed', 'incomplete']), cleanup: z.enum(['passed', 'failed', 'unknown', 'unneeded']),
  run: z.strictObject({ repository: safe(/^[\w-]{1,39}\/[\w.-]{1,100}$/), id: safe(/^[1-9]\d{0,19}$/),
    attempt: z.int().positive(), job: z.literal('source') }),
  revision: z.strictObject({ base: sha, head: sha, tested: sha }),
  evidence: z.array(fact).max(32),
}).refine(r => r.evidence.every((item, i) => item.id === 'E' + (i + 1)))

export type Failure = z.infer<typeof failure>

export async function boundedFile(file: string, limit = 65536): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    if (stat.isFile() && stat.size <= limit) {
      const bytes = Buffer.alloc(stat.size + 1)
      if ((await handle.read(bytes)).bytesRead === stat.size) return new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, stat.size))
    }
    throw new Error()
  } finally {
    await handle.close()
  }
}

export function parseFailure(text: string): Failure {
  try {
    if (Buffer.byteLength(text) <= 65536) return failure.parse(JSON.parse(text))
  } catch { /* Never echo untrusted input in a schema error. */ }
  throw new NimbaError('INVALID_EVIDENCE', 'Expected a version 1 source validation report of at most 64 KiB.')
}

export type VerificationReport = Pick<Failure, 'outcome' | 'cleanup' | 'evidence'> | { local: true, evidence: Failure['evidence'] }

export function localFacts(values: unknown[]): Failure['evidence'] {
  const parsed = z.array(fact).max(32).safeParse(values)
  return parsed.success ? parsed.data : []
}

export function eligible(report: VerificationReport) {
  return ('local' in report || report.outcome === 'failed' && report.cleanup === 'passed') && report.evidence.length > 0
    && report.evidence.every(f => f.code === 'DEPLOY_FAILED' || f.code === 'TESTS_FAILED')
}
