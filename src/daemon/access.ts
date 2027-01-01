import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { loadConfig } from '@db-lyon/flowkit'
import { DaemonError, type AccessRequest, type RunContext } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { library } from '../config.js'
import { standardFlows } from '../import/index.js'
import { OrgRecords } from '../orgs/records.js'
import { settings } from '../policy.js'
import { redact } from '../services/redact.js'
import { fingerprint } from './contract.js'
import { configuration } from './repair.js'
import { assertRevision } from './revision.js'

const label = z.string().regex(/^[a-zA-Z_][\w-]{0,99}$/).refine(name => redact(name) === name && !/00D[a-z\d]{12}/i.test(name))
const job = z.strictObject({ kind: z.enum(['task', 'flow']), name: label, org: label.max(24).optional() })
export const plan = z.strictObject({ kind: z.literal('plan'), flow: label })
const blocked = { effect: 'control', operation: 'private' } as const

export function sessionToken(root: string) {
  const path = process.env.NIMBA_SESSION_FILE
  if (path === undefined) return
  try {
    const stat = lstatSync(path)
    const part = relative(realpathSync.native(root), realpathSync.native(path))
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 ||
      !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep) ||
      process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw new Error()
    const token = readFileSync(path, 'utf8')
    if (/^[a-f0-9]{64}$/.test(token)) return token
  } catch { /* Do not include the credential or path in diagnostics. */ }
  throw new DaemonError('Use a private session file outside this project.', 403)
}

const step = z.object({ task: z.string().optional(), flow: z.string().optional() })
const manifest = z.object({ flows: z.record(z.string(), z.object({ steps: z.record(z.string(), step) })).default({}) })

// Never evaluate a condition, instantiate a task or activate a plugin to show a plan.
export function staticPlan(root: string, name: string) {
  const { config } = loadConfig({ filename: 'nimba.yml', schema: manifest, configDir: root, envVar: 'NIMBA_ENV' })
  const flows = { ...library.flows, ...standardFlows().flows, ...config.flows }
  const rows: { name: string; path: string; type: 'flow' | 'task' }[] = []
  function visit(key: string, path: string, depth: number) {
    if (depth > 32 || !Object.hasOwn(flows, key)) throw new DaemonError('Flow unavailable for static planning.', 400)
    for (const [number, item] of Object.entries(flows[key]!.steps)) {
      const child = item.flow ?? item.task
      if (!child || !label.safeParse(child).success || !/^\d+$/.test(number) || rows.length >= 500)
        throw new DaemonError('Cannot represent this flow as a static plan.', 400)
      const next = path + number
      rows.push({ path: next, name: child, type: item.flow ? 'flow' : 'task' })
      if (item.flow) visit(child, next + '.', depth + 1)
    }
  }
  visit(name, '', 0)
  return rows
}

async function target(root: string, org?: string) {
  if (!org) return
  const record = new OrgRecords(root).get(org)
  if (record?.state !== 'created' || !(Date.parse(record.expires) > Date.now()))
    throw new DaemonError('Choose an existing project scratch org.', 403)
  const { stdout } = await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'],
    { cwd: root, windowsHide: true, timeout: 10000 })
  const revision = stdout.trim()
  await assertRevision(root, revision)
  return { orgId: record.orgId, username: record.username, revision }
}

async function bound(root: string, org?: string) {
  const identity = await target(root, org)
  const policy = settings(root)
  const binding = fingerprint([await configuration(root), identity, policy.user, policy.project])
  return { binding, identity }
}

export async function access(root: string, method: string, input: unknown): Promise<AccessRequest> {
  if (method === 'inspect' && plan.safeParse(input).success) return { effect: 'plan', operation: 'plan' }
  if (method !== 'start') return blocked
  const parsed = job.safeParse(input)
  if (!parsed.success) return blocked
  const { kind, name, org } = parsed.data
  const operation = [kind, name, org].filter(Boolean).join('/')
  if (operation.length > 128) return blocked
  const { binding } = await bound(root, org)
  return { effect: 'execute', operation, binding }
}

export async function verifyDelegate(root: string, ctx: RunContext, org?: string) {
  ctx.assertActive?.()
  const { binding, identity } = await bound(root, org)
  if (binding !== ctx.binding) throw new DaemonError('The approved project or target changed.', 403)
  ctx.assertActive?.()
  return identity
}
