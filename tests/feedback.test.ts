import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { confirmFeedback, type FeedbackReview } from '@db-lyon/flowkit/feedback'
import { SettingsStore } from '@db-lyon/flowkit/settings'
import { z } from 'zod'
import { access } from '../src/daemon/access.js'
import { feedbackMode, handleFeedback, reportInput, setFeedbackMode } from '../src/feedback/index.js'
import { issue, send } from '../src/feedback/delivery.js'

vi.mock('@db-lyon/flowkit/feedback', async importOriginal => ({
  ...await importOriginal<typeof import('@db-lyon/flowkit/feedback')>(), confirmFeedback: vi.fn(),
}))
const report = { kind: 'missing-tool', title: 'List dependencies', body: 'Show which packages depend on each other.' }
const fetchStub = vi.fn()
let home: string
let root: string
function run(command: unknown) { return handleFeedback(root, { kind: 'feedback', command }) }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nimba-feedback-'))
  root = join(home, 'ExampleCheckout')
  mkdirSync(root)
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('GH_TOKEN', 'stand-in')
  vi.stubGlobal('fetch', fetchStub)
  setFeedbackMode(root, 'defer')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('exposes only private daemon operations, never an approval or send action', async () => {
  const input = { kind: 'feedback', command: { action: 'queue', report } }
  expect(await access(root, 'inspect', input)).toMatchObject({ effect: 'control' })
  for (const action of ['send', 'approve']) expect(() => run({ action, report })).toThrow()
  expect(() => run({ action: 'preview', report, destination: 'https://example.test' })).toThrow()
  expect(run({ action: 'list' })).toEqual([])
  setFeedbackMode(root, 'off')
  expect(feedbackMode(root)).toBe('off')
  expect(() => run(input.command)).toThrow(/off/)
  expect(fetchStub).not.toHaveBeenCalled()
})

it('keeps Salesforce evidence and privileged material out of drafts', () => {
  for (const body of ['001000000000000AAA', 'SELECT Name FROM Account', 'https://sandbox.my.salesforce.com',
    'Class.Example.run', 'Sales__c', 'frontdoor: secret', 'username: demo', 'CONFIDENTIAL', '\u001b[2Jhide'])
    expect(() => run({ action: 'queue', report: { ...report, body } })).toThrow()
  expect(run({ action: 'list' })).toEqual([])
  const preview = run({ action: 'preview', report: { ...report, body: 'ExampleCheckout me@example.test\nBearer private-key' } })
  expect(JSON.stringify(preview)).not.toMatch(/ExampleCheckout|me@example|private-key/)
})

it('requires an explicit trusted plugin route and rejects a changed destination', () => {
  const command = { action: 'queue', report: { ...report, plugin: '@example/tool' } }
  expect(() => run(command)).toThrow(/trusted/)
  const store = new SettingsStore(join(home, '.nimba', 'feedback', 'routes'), root)
  const set = (repo: string) => store.write('user', store.read('user').revision, { '@example/tool': repo })
  set('https://example.test')
  expect(() => run(command)).toThrow(/trusted/)
  set('demo/tracker')
  const draft = run(command)
  expect(draft).toMatchObject({ destination: 'https://github.com/demo/tracker/issues' })
  if (!('id' in draft)) throw new Error('Missing draft')
  set('demo/other')
  expect(() => run({ action: 'show', id: draft.id })).toThrow(/destination/)
})

function fixture() {
  const draft = z.object({ id: z.uuid(), createdAt: z.number(), status: z.enum(['queued', 'claimed']),
    destination: z.string(), report: reportInput })
  const { id } = draft.parse(run({ action: 'queue', report }))
  const review = draft.extend({ revision: z.string() }).parse(run({ action: 'show', id }))
  const claim = async () => draft.parse(run({ action: 'claim', id, revision: review.revision }))
  return { review, claim }
}

it('binds terminal approval to one exact payload and never follows a redirect or replays', async () => {
  const { review, claim } = fixture()
  vi.mocked(confirmFeedback).mockResolvedValueOnce(false).mockResolvedValue(true)
  await expect(send(review, claim)).resolves.toEqual({ sent: false })
  expect(fetchStub).not.toHaveBeenCalled()
  fetchStub.mockResolvedValueOnce(new Response('{"number":17}', { status: 201 }))
  await expect(send(review, claim)).resolves.toEqual({ sent: true, issue: review.destination + '/17' })
  const body = JSON.stringify(issue(review).payload, null, 2)
  expect(confirmFeedback).toHaveBeenCalledWith(review.destination, body)
  expect(fetchStub).toHaveBeenCalledWith('https://api.github.com/repos/Nimba-Solutions/nimba/issues',
    expect.objectContaining({ method: 'POST', redirect: 'error', body }))
  await expect(send(review, claim)).rejects.toThrow()
  expect(fetchStub).toHaveBeenCalledTimes(1)
})

it('refuses changed drafts and never retries an ambiguous response', async () => {
  const { review, claim } = fixture()
  vi.mocked(confirmFeedback).mockResolvedValue(true)
  const altered: FeedbackReview = { ...review, report: { ...review.report, title: 'changed' } }
  await expect(send(altered, claim)).rejects.toThrow(/changed/)
  expect(fetchStub).not.toHaveBeenCalled()
  const second = fixture()
  fetchStub.mockRejectedValueOnce(new Error('stand-in secret'))
  await expect(send(second.review, second.claim)).rejects.toThrow(/could not be confirmed/)
  await expect(send(second.review, second.claim)).rejects.toThrow()
  expect(fetchStub).toHaveBeenCalledTimes(1)
})
