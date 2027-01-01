import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lock } from 'proper-lockfile'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { RequestGuard } from './guards.js'

const current = new AsyncLocalStorage<RequestGuard>()
export const mutationGuard = () => current.getStore()
const entry = z.object({
  id: z.uuid(), at: z.string(), method: z.string(), orgId: z.string(), target: z.string(),
  status: z.number().optional(),
})
export type Mutation = z.infer<typeof entry>

/** Keep the same user from writing to one org from two worktrees. Never put a request body or path on disk. */
export class Mutations {
  constructor(private readonly history: string, private readonly leases: string) {}

  private path(run: string) { return join(this.history, z.uuid().parse(run) + '.jsonl') }

  list(run: string) {
    const path = this.path(run)
    const writes = new Map<string, Mutation>()
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split('\n')
      // Only the last line can be incomplete after a crash.
      for (const line of lines.slice(0, -1)) {
        const event = entry.parse(JSON.parse(line))
        writes.set(event.id, event)
      }
    }
    return [...writes.values()]
  }

  async run<T>(run: string, work: () => Promise<T>) {
    const held = new Map<string, Promise<() => Promise<void>>>()
    const pending = new WeakMap<object, Mutation>()
    let closed = false
    let lost = false
    const append = (event: Mutation) => appendFileSync(this.path(run), JSON.stringify(event) + '\n', { mode: 0o600, flush: true })
    const guard: RequestGuard = {
      name: 'daemon-write', order: 1000, appliesTo: request => request.writes,
      before: async request => {
        if (closed || lost) throw new NimbaError('LEASE_LOST', 'The run no longer owns this org.')
        const orgId = request.org.orgId
        const key = createHash('sha256').update(orgId.slice(0, 15)).digest('hex')
        let acquired = held.get(key)
        if (!acquired) {
          mkdirSync(this.leases, { recursive: true, mode: 0o700 })
          acquired = lock(join(this.leases, key), { realpath: false, stale: 30000, onCompromised: () => { lost = true } })
          held.set(key, acquired)
        }
        await acquired.catch(() => { throw new NimbaError('ORG_BUSY', 'Cannot lock the org. Check for another local run and verify permissions on the Nimba directory.') })
        if (closed || lost) throw new NimbaError('LEASE_LOST', 'The run no longer owns this org.')
        mkdirSync(this.history, { recursive: true, mode: 0o700 })
        const event = { id: randomUUID(), at: new Date().toISOString(), method: request.method, orgId,
          target: createHash('sha256').update(request.path).digest('hex') }
        append(event)
        pending.set(request, event)
      },
      after: async (request, response) => {
        const event = pending.get(request)
        if (event) append({ ...event, status: response.statusCode })
      },
    }
    try {
      const result = await current.run(guard, work)
      if (lost) throw new NimbaError('LEASE_LOST', 'The org lock expired. Check Salesforce before retrying.')
      return result
    } finally {
      closed = true
      await Promise.allSettled([...held.values()].map(async lease => (await lease)()))
    }
  }
}
