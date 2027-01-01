import type { Guard } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { HttpResponse, OrgIdentity, OrgKind, OrgRequest } from './requests.js'

export type RequestGuard = Guard<OrgRequest, HttpResponse>
export type WriteRule = 'allow' | 'confirm' | 'deny'
export type WritePolicy = Record<OrgKind, WriteRule>
export type Confirm = (org: OrgIdentity) => Promise<boolean>

export const defaultPolicy: WritePolicy = { scratch: 'allow', sandbox: 'confirm', production: 'confirm' }

/** Apply the project's rule for this kind of org. `confirm` asks once for each org in a run. */
export function writePolicy(policy: WritePolicy, confirm: Confirm): RequestGuard {
  const answers = new Map<string, Promise<boolean>>()
  return {
    name: 'write-policy',
    order: 10,
    appliesTo: request => request.writes,
    async before({ org }) {
      const rule = policy[org.kind]
      if (rule === 'allow') return
      if (rule === 'deny') throw new NimbaError('WRITE_DENIED', `This project does not allow changes to a ${org.kind} org (${org.username}).`)
      if (!answers.has(org.orgId)) answers.set(org.orgId, confirm(org))
      if (!await answers.get(org.orgId)) throw new NimbaError('WRITE_DECLINED', `Changes to ${org.username} were not approved.`)
    },
  }
}

export type WriteRecord = { id: string; orgId: string; method: string; path: string }
export interface WriteJournal {
  sending(write: WriteRecord): Promise<void>
  /** `refused` means that the answer proves that the write did nothing. */
  answered(id: string, status: number, refused: boolean): Promise<void>
}

/**
 * Whether an answer proves that its write did nothing. Apex that does not compile never starts. Apex that throws is
 * not on the list: Salesforce undoes its changes to records, but not a callout or an event that is published immediately.
 */
function isRefused({ path }: OrgRequest, { statusCode, body }: HttpResponse): boolean {
  // Apex behind a REST address chooses its own status, whatever it did before.
  if (statusCode >= 400 && statusCode < 500 && statusCode !== 408) return !path.includes('/services/apexrest/')
  return /\/executeAnonymous$/.test(path) && statusCode === 200 && (JSON.parse(body) as { compiled?: boolean }).compiled === false
}

/**
 * Record each write before it is sent, and its answer after. A write with no recorded answer may
 * or may not have reached Salesforce, so nothing may repeat it without looking first.
 */
export function journalWrites(journal: WriteJournal, newId: () => string = () => crypto.randomUUID()): RequestGuard {
  return {
    name: 'write-journal',
    order: 90,
    appliesTo: request => request.writes,
    async before(request) {
      const id = newId()
      request.meta.set('journal', id)
      await journal.sending({ id, orgId: request.org.orgId, method: request.method, path: request.path })
    },
    async after(request, response) {
      await journal.answered(request.meta.get('journal') as string, response.statusCode, isRefused(request, response))
    },
  }
}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new NimbaError('CANCELLED', 'The run was cancelled. Work that Salesforce had already accepted may still finish.')
}

export const stopWhenCancelled = (signal: AbortSignal | undefined): RequestGuard =>
  ({ name: 'cancel', order: 1, before: async () => throwIfCancelled(signal) })
