import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { InvocationCallbacks, RunContext } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { loginUrl } from '../orgs/login.js'
import { enforce } from '../policy.js'
import { Org } from '../salesforce/org.js'
import type { OrgIdentity } from '../salesforce/requests.js'

const username = z.string().min(1)
export const orgActions = [
  z.strictObject({ kind: z.literal('details'), username }),
  z.strictObject({ kind: z.literal('browser'), username, path: z.string().optional() }),
  z.strictObject({ kind: z.literal('shell'), username, name: z.string().min(1), script: z.string().optional(),
    code: z.string().optional(), terminal: z.boolean() }),
] as const
type OrgAction = z.infer<typeof orgActions[number]>
export type ShellAction = Extract<OrgAction, { kind: 'shell' }>
export type OrgDetails = Pick<OrgIdentity, 'kind' | 'orgId'> & { instanceUrl: string; apiVersion: string; namespace: string | null }

export async function orgAction(action: OrgAction, ctx: RunContext, cb: InvocationCallbacks) {
  ctx.signal.throwIfAborted()
  if (action.kind === 'shell') return shell(action, ctx.signal, cb)
  const org = await Org.connect(action.username)
  if (action.kind === 'browser') return loginUrl(org, action.path)
  const { kind, orgId } = org.identity
  return { kind, orgId, instanceUrl: org.connection.instanceUrl,
    apiVersion: org.connection.getApiVersion(), namespace: org.namespace } satisfies OrgDetails
}

async function input(stdin: Writable, cb: InvocationCallbacks) {
  while (!stdin.destroyed) {
    const chunk = await cb.call<Buffer | null>('shellInput')
    if (!chunk) return stdin.end()
    if (!stdin.destroyed && !stdin.write(chunk)) await once(stdin, 'drain')
  }
}

async function output(stream: Readable, channel: 'stdout' | 'stderr', cb: InvocationCallbacks) {
  for await (const chunk of stream) await cb.call('shellOutput', channel, chunk)
}

// A shell has the caller's local privileges. Never evaluate it in a shared daemon or put code in argv.
async function shell(action: ShellAction, signal: AbortSignal, cb: InvocationCallbacks) {
  enforce('scripts')
  const child = spawn(process.execPath, [join(import.meta.dirname, '../cli/shell-child.js')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const stop = () => { if (child.exitCode === null) child.kill('SIGKILL') }
  const closed = once(child, 'close')
  signal.addEventListener('abort', stop, { once: true })
  child.stdin!.on('error', stop)
  child.on('message', function receive(message: { ready?: boolean; identity?: OrgIdentity }) {
    if (message.ready) {
      child.off('message', receive)
      void input(child.stdin!, cb).catch(stop)
    } else if (message.identity) {
      void cb.call<boolean>('approve', message.identity).then(answer => {
        if (child.connected) child.send(answer === true)
      }).catch(stop)
    }
  })
  try {
    child.send(action)
    const [[code]] = await Promise.all([closed, output(child.stdout!, 'stdout', cb), output(child.stderr!, 'stderr', cb)])
    signal.throwIfAborted()
    if (code !== 0) throw new NimbaError('SHELL_FAILED', 'The org shell exited unsuccessfully.')
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}
