import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { expect, it, vi } from 'vitest'
import { errorCommands } from '../src/cli/error.js'

it('only shares reviewed metadata and rejects a stale preview', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-'))
  try {
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home)
    vi.stubEnv('GITHUB_TOKEN', 'synthetic-token')
    const requests: string[] = []
    vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
      requests.push(String(request.body))
      return Response.json({ html_url: 'https://example.invalid/gist' })
    })
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const run = (...args: string[]) => {
      const program = new Command()
      errorCommands(program)
      return program.parseAsync(['error', 'gist', ...args], { from: 'user' })
    }
    const directory = join(home, '.nimba', 'logs')
    await mkdir(directory, { recursive: true })
    const save = (error?: string) => writeFile(join(directory, 'last-run.json'), JSON.stringify({
      versions: 'private-value', command: 'nimba task run customer-name', messages: ['person@example.invalid'],
      started: 'ghp_example', ended: '/home/user/path', error,
    }), { mode: 0o600 })
    await save('private failure')
    await run()
    const digest = /--publish ([a-f0-9]{64})/.exec(output.mock.calls.flat().join(''))![1]!
    await save()
    await expect(run('--publish', digest)).rejects.toMatchObject({ code: 'STALE_PREVIEW' })
    expect(requests).toHaveLength(0)
    await save('private failure')
    await run('--publish', digest)
    expect(requests).toHaveLength(1)
    const gist = JSON.parse(requests[0]!)
    expect(gist.public).toBe(false)
    expect(gist.files['nimba-run.txt'].content).toBe('Unknown versions\nnimba task\nunknown to unknown\nError recorded')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
