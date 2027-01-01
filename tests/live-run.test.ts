import { afterEach, expect, it, vi } from 'vitest'
import { displayedFailure, LiveRun } from '../src/cli/live-run.js'
import type { Step } from '../src/cli/run-events.js'

const flow: Step = { kind: 'flow', path: '2', name: 'deploy_unmanaged', depth: 0 }
const deploy: Step = { kind: 'task', path: '2/2', name: 'deploy', depth: 1 }
const skipped: Step = { ...deploy, path: '2/3' }
const next: Step = { ...flow, path: '3', name: 'config_dev' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function screen() {
  vi.stubEnv('NO_COLOR', '1')
  const writes = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const view = new LiveRun()
  view.render({ event: 'run.start', kind: 'flow', name: 'dev_org', project: 'demo' })
  view.render({ event: 'plan', name: 'dev_org', steps: [flow, next] })
  view.render({ event: 'step.start', ...flow })
  view.render({ event: 'plan', name: flow.name, steps: [deploy, skipped] })
  view.render({ event: 'step.start', ...deploy, classPath: 'nimba.Deploy' })
  return { view, writes, last: () => String(writes.mock.calls.at(-1)?.[0]) }
}

it('replaces progress with one result per task, retaining the pending steps while it runs', () => {
  const { view, writes, last } = screen()
  view.render({ event: 'message', level: 'info', message: '24/45 components', progress: 24 / 45 })
  expect(last()).toMatch(/02.*deploy_unmanaged.*1\/2 steps/)
  expect(last()).toContain('53%')
  expect(last()).toContain('24/45 components')
  expect(last()).toContain('○ config_dev')
  expect(writes.mock.calls.some(([line]) => /\x1b\[\d+A/.test(String(line)))).toBe(true)
  view.render({ event: 'message', level: 'info', message: 'Deployment succeeded.', summary: '45 components' })
  view.render({ event: 'message', level: 'info', message: '6 updated', summary: '6 updated', appendSummary: true })
  view.render({ event: 'step.end', ...deploy, status: 'done', durationMs: 11_000 })
  view.render({ event: 'step.end', ...skipped, status: 'skipped', durationMs: 0, reason: 'Condition was false.' })
  view.render({ event: 'step.end', ...flow, status: 'done', durationMs: 12_000 })
  view.render({ event: 'step.end', ...next, status: 'done', durationMs: 10 })
  view.render({ event: 'run.end', name: 'dev_org', success: true, durationMs: 12_010, counts: { done: 1, skipped: 1, failed: 0, ignored: 0 } })
  expect(last()).toMatch(/02  deploy_unmanaged +12s/)
  expect(last()).toMatch(/✓ deploy +45 components · 6 updated +11s/)
  expect(last()).toMatch(/– deploy +Condition not met/)
  expect(last()).not.toMatch(/24\/45|◉|○|2\/2|nimba\.Deploy|│/)
})

it('shows a nested failure once, next to the task, with its diagnostic and location', () => {
  const { view, last } = screen()
  const reason = 'AccountService.cls:42\nVariable does not exist: accountId'
  view.render({ event: 'message', level: 'info', message: 'Deployment failed · 1 component error' })
  view.render({ event: 'message', level: 'info', message: reason })
  for (const step of [deploy, flow]) view.render({ event: 'step.end', ...step, status: 'failed', durationMs: 8400, reason })
  view.render({ event: 'run.end', name: 'dev_org', success: false, durationMs: 8500, error: reason,
    counts: { done: 0, skipped: 0, failed: 1, ignored: 0 } })
  expect(last()).toMatch(/× deploy\s+8.4s\s+┃ Deployment failed · 1 component error/)
  expect(last().match(/AccountService.cls:42/g)).toHaveLength(1)
  expect(last()).toContain('Variable does not exist: accountId')
  expect(displayedFailure(new Error(reason))).toBe(true)
  expect(displayedFailure(new Error('A different error'))).toBe(false)
})
