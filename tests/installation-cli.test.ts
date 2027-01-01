import { Command } from 'commander'
import { afterEach, expect, it, vi } from 'vitest'
import { checkRelease } from '../scripts/install.mjs'
import { updateCommand } from '../src/cli/update.js'

vi.mock('../scripts/install.mjs', () => ({
  checkRelease: vi.fn((installed: string, version: string) => ({
    installed, version, newer: true, sha256: 'a'.repeat(64), node: '22.18.0', release: 'https://example.test',
  })),
}))
afterEach(() => vi.restoreAllMocks())

it('checks a pinned version and prints installer guidance without installing', async () => {
  const cli = new Command().enablePositionalOptions().version('0.0.1')
  updateCommand(cli)
  let text = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { text += String(chunk); return true })
  await cli.parseAsync(['update', '--version', '0.2.0-beta.2'], { from: 'user' })
  expect(checkRelease).toHaveBeenCalledWith(expect.any(String), '0.2.0-beta.2')
  expect(text).toContain('node scripts/install.mjs update --version 0.2.0-beta.2 --sha256 ' + 'a'.repeat(64) + ' --preview')
})

it('reports installed and candidate versions in machine-readable output', async () => {
  const cli = new Command()
  updateCommand(cli)
  let text = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { text += String(chunk); return true })
  await cli.parseAsync(['update', '--version', '0.2.0-beta.2', '--json'], { from: 'user' })
  expect(JSON.parse(text)).toMatchObject({ installed: expect.any(String), version: '0.2.0-beta.2', node: '22.18.0' })
})
