import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DaemonTurns } from '../src/daemon/turns.js'

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
const action = { kind: 'flow', name: 'privateFlow', org: 'privateOrg' } as const
const context = () => ({ id: randomUUID(), signal: new AbortController().signal })

describe.skipIf(major < 22 || (major === 22 && minor < 19))('durable daemon turns', () => {
  let directory: string
  let file: string
  let turns: DaemonTurns
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'nimba-turns-'))
    file = join(directory, 'turns.sqlite')
    turns = new DaemonTurns(file)
  })
  afterEach(async () => {
    await turns.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('returns the original ID during execution and after restart without saving private results', async () => {
    const session = randomUUID(), turn = randomUUID(), ctx = context()
    const duplicate = vi.fn(async () => 'unexpected')
    const saved = { sessionId: session, turnId: turn, runId: ctx.id }
    const result = await turns.execute(session, turn, ctx, action, async () => {
      expect(await turns.execute(session, turn, context(), action, duplicate)).toEqual({ ...saved, state: 'accepted' })
      return 'privateResult'
    })
    expect(result).toBe('privateResult')
    await turns.close()
    turns = new DaemonTurns(file)
    expect(await turns.execute(session, turn, context(), action, duplicate)).toEqual({ ...saved, state: 'succeeded' })
    await expect(turns.execute(session, turn, context(), { ...action, org: 'different' }, duplicate)).rejects.toThrow()
    expect(duplicate).not.toHaveBeenCalled()
    expect(await turns.turnHistory(session)).toEqual([{ ...saved, state: 'succeeded' }])
    expect(await turns.turnHistory(randomUUID())).toEqual([])
    for (const name of await readdir(directory)) {
      expect(await readFile(join(directory, name), 'utf8')).not.toMatch(/privateFlow|privateOrg|privateResult/)
    }
  })

  it('remembers failures and cancellations without repeating work or returning the original error', async () => {
    const session = randomUUID(), turn = randomUUID()
    const fail = vi.fn(async () => { throw new Error('privateError') })
    await expect(turns.execute(session, turn, context(), action, fail)).rejects.toThrow('privateError')
    expect(await turns.execute(session, turn, context(), action, fail)).toMatchObject({ state: 'failed' })
    await expect(turns.execute(session, randomUUID(), { ...context(), signal: AbortSignal.abort() }, action, fail)).rejects.toThrow()
    expect(fail).toHaveBeenCalledOnce()
    expect((await turns.turnHistory(session)).map(item => item.state)).toEqual(['failed', 'cancelled'])
  })
})
