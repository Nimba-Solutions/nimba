import { stripVTControlCharacters } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { RunOutput } from '../src/cli/run-output.js'
import { failure, heading, success, table, warn } from '../src/cli/terminal.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function capture() {
  let stdout = '', stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true })
  return () => ({ stdout, stderr })
}

it('keeps credentials out of human output and diagnostics off stdout', () => {
  const read = capture()
  vi.stubEnv('NO_COLOR', '1')
  heading('Services')
  table([['Login', 'force://private'], ['Status', 'Ready\nConnected']])
  success('Connected')
  warn('Expired token=private')
  failure('Login failed\nTry again')
  expect(read().stdout).toBe('Services\nLogin   [hidden]\nStatus  Ready\n        Connected\n✓ Connected\n')
  expect(read().stderr).toBe('! Expired token=[hidden]\n× Login failed\n  Try again\n')
})

it('aligns Actions summaries and durations without cursor controls', () => {
  const read = capture()
  vi.stubEnv('GITHUB_ACTIONS', 'true')
  vi.stubEnv('NO_COLOR', undefined)
  vi.stubEnv('TERM', 'xterm')
  const output = new RunOutput({})
  const step = { name: 'update_dependencies', path: '3/1', depth: 1, kind: 'task' } as const
  output.emit({ event: 'step.start', name: 'dependencies', kind: 'flow', path: '3', depth: 0 })
  output.emit({ event: 'step.start', ...step })
  output.focus(step)
  output.logger.info('Install order', { summary: '4 dependencies' })
  output.emit({ event: 'step.end', ...step, durationMs: 75400, status: 'done' })
  const { stderr, stdout } = read()
  expect(stdout).toBe('')
  expect(stderr).not.toContain('\r')
  expect(stripVTControlCharacters(stderr)).toMatch(/✓ update_dependencies +4 dependencies +1m 15s/)
  if (!process.stderr.isTTY) expect(stderr).toContain('\x1b[32m')
})

it('keeps the timing on the status line when a summary needs its own row', () => {
  const read = capture()
  vi.stubEnv('GITHUB_ACTIONS', 'true')
  vi.stubEnv('NO_COLOR', '1')
  const output = new RunOutput({})
  const step = { name: 'deploy', path: '1', depth: 0, kind: 'task' } as const
  output.emit({ event: 'step.start', ...step })
  output.focus(step)
  const summary = '35 components deployed · 18 tests passed · 2 warnings'
  output.logger.info('Deployment complete', { summary })
  output.emit({ event: 'step.end', ...step, durationMs: 3200, status: 'done' })
  expect(read().stderr).toMatch(/✓ 1  deploy +3\.2s\n   35 components deployed/)
})
