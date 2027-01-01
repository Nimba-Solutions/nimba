import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Mutations } from '../src/salesforce/mutations.js'
import { localOrg } from './server.js'

it('locks the same org across worktrees until completion and preserves unanswered writes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-writes-'))
  const registry = (project: string) => new Mutations(join(home, project), join(home, 'leases'))
  const first = registry('first'), second = registry('second')
  const run = randomUUID(), next = randomUUID()
  const competitor = () => second.run(next, async () => {
    const server = await localOrg(() => ({}))
    try {
      await server.org.whileAnotherProgramWrites('private command', async () => true)
    } finally { await server.close() }
  })
  try {
    await first.run(run, async () => {
      const server = await localOrg(() => ({}))
      try {
        await server.org.whileAnotherProgramWrites('private command', async () => {
          expect(first.list(run)).toMatchObject([{ method: 'RUN' }])
          expect(first.list(run)[0]?.status).toBeUndefined()
        })
        await expect(competitor()).rejects.toMatchObject({ code: 'ORG_BUSY' })
        expect(second.list(next)).toEqual([])
        await expect(server.org.whileAnotherProgramWrites('secret', async () => { throw new Error('lost') })).rejects.toThrow('lost')
      } finally { await server.close() }
    })
    await competitor()
    const writes = registry('first').list(run)
    expect(writes).toHaveLength(2)
    expect(writes.map(write => write.status)).toEqual([200, undefined])
    expect(JSON.stringify(writes)).not.toMatch(/private|secret|lost/)
    expect(second.list(next)).toMatchObject([{ status: 200 }])
  } finally { await rm(home, { recursive: true, force: true }) }
})
