import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feedbackCommands } from '../src/cli/feedback.js'
import { handleFeedback } from '../src/feedback/index.js'

let home: string
let root: string
const inspect = vi.fn(async (input: unknown) => handleFeedback(root, input))
vi.mock('../src/daemon/client.js', () => ({ connect: async () => ({ inspect }) }))

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nimba-feedback-cli-'))
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  root = join(home, 'project')
  mkdirSync(root)
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected request') }))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function cli(...args: string[]) {
  const program = new Command().exitOverride()
  feedbackCommands(program)
  let text = ''
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { text += String(chunk); return true })
  try {
    await program.parseAsync(['feedback', ...args], { from: 'user' })
    return JSON.parse(text)
  } finally { output.mockRestore() }
}

it('previews locally, exports the queued issue and blocks noninteractive sends', async () => {
  expect(await cli('mode')).toEqual({ mode: 'off' })
  await cli('mode', 'defer')
  const args = ['workaround', '--title', 'Repeated steps', '--body', 'I ran each check separately.']
  const preview = await cli('preview', ...args)
  expect(await cli('list')).toEqual([])
  const { id } = await cli('queue', ...args)
  expect(await cli('export', id)).toEqual(preview)
  vi.stubEnv('GH_TOKEN', 'stand-in')
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
  try {
    await expect(cli('send', id)).rejects.toThrow(/interactive terminal/)
  } finally {
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty)
    else Reflect.deleteProperty(process.stdin, 'isTTY')
  }
  expect(await cli('list')).toMatchObject([{ id, status: 'queued' }])
  await cli('discard', id)
  expect(await cli('list')).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
})
