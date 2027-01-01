import { createHash } from 'node:crypto'
import type { RunContext } from '@db-lyon/flowkit/daemon'
import type { DurableSessions, DurableTurn } from '@db-lyon/flowkit/durable'
import { z } from 'zod'
import { NimbaError } from '../errors.js'

const summary = z.object({
  sessionId: z.uuid(), turnId: z.uuid(), runId: z.uuid(),
  state: z.enum(['accepted', 'succeeded', 'failed', 'cancelled']),
})
export type TurnSummary = z.infer<typeof summary>

function publicTurn({ sessionId, turnId, jobId, state, output }: DurableTurn): TurnSummary {
  return summary.parse({ sessionId, turnId, runId: jobId, state: state === 'done' ? output?.state : state })
}

export class DaemonTurns {
  private sessions?: Promise<DurableSessions>

  constructor(private readonly file: string) {}

  private open() {
    return this.sessions ??= import('@db-lyon/flowkit/durable')
      .then(({ DurableSessions }) => DurableSessions.open(this.file))
      .catch(() => {
        this.sessions = undefined
        throw new NimbaError('TURNS_UNAVAILABLE', 'Cannot open the durable session database. Check the runtime and storage permissions.')
      })
  }

  async close(): Promise<void> {
    await (await this.sessions)?.close()
  }

  async turnHistory(sessionId: string): Promise<TurnSummary[]> {
    return (await (await this.open()).history(z.uuid().parse(sessionId))).map(publicTurn)
  }

  async lookup(sessionId: string, turnId: string, action: { kind: string; name: string; org?: string }) {
    const turns = await (await this.open()).history(sessionId)
    const found = turns.find(turn => turn.turnId === turnId)
    if (!found) return
    if (found.input.digest !== fingerprint(action)) throw new NimbaError('TURN_CONFLICT', 'This turn already names a different request.')
    return publicTurn(found).runId
  }

  async execute<T>(sessionId: string, turnId: string, ctx: Pick<RunContext, 'id' | 'signal'>,
    action: { kind: 'task' | 'flow'; name: string; org?: string }, work: () => Promise<T>): Promise<T | TurnSummary> {
    const sessions = await this.open()
    // A turn identifies a request, but the database must not retain names, org aliases or results.
    const digest = fingerprint(action)
    const { created, turn } = await sessions.begin(z.uuid().parse(sessionId), z.uuid().parse(turnId),
      { digest }, z.uuid().parse(ctx.id))
    if (!created) return publicTurn(turn)
    let result: T
    try {
      ctx.signal.throwIfAborted()
      result = await work()
    } catch (error) {
      await sessions.finish(sessionId, turnId, { state: ctx.signal.aborted ? 'cancelled' : 'failed' })
      throw error
    }
    await sessions.finish(sessionId, turnId, { state: ctx.signal.aborted ? 'cancelled' : 'succeeded' })
    return result
  }
}

function fingerprint(action: { kind: string; name: string; org?: string }) {
  return createHash('sha256').update(JSON.stringify([action.kind, action.name, action.org])).digest('hex')
}
