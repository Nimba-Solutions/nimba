import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ciCommand } from '../src/recovery/ci.js'
import { localOrg } from './server.js'

const edits = [{ path: 'force-app/main/default/classes/Example.cls', original: 'return cout; // private', content: 'return count; // private' }]
const subject = 'fix(apex): replace cout with count in Example'
const messages = [{ role: 'user', content: 'Explain the failure.' }]
const secret = 'not-for-logs'
let close: () => Promise<unknown>
let requests: { model: string; messages: typeof messages; max_tokens: number }[]
let replies: string[]

beforeEach(async () => {
  replies = [subject]
  requests = []
  const { org, close: stop } = await localOrg(({ method, path, body }) => {
    if (method !== 'POST' || path !== '/v1/chat/completions') return undefined
    requests.push(body)
    return { choices: [{ message: { role: 'assistant', content: replies.shift() } }] }
  })
  close = stop
  vi.stubEnv('NIMBA_AI_PROVIDER', 'openai-compatible')
  vi.stubEnv('NIMBA_AI_MODEL', 'runner-model')
  vi.stubEnv('NIMBA_AI_ENDPOINT', org.connection.instanceUrl + '/v1')
  vi.stubEnv('NIMBA_AI_KEY', secret)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await close()
})

it('selects runner defaults without enabling fixes and drops endpoints when switching providers', async () => {
  expect(JSON.parse(await ciCommand('settings', { bundledModel: 'runner-bundle', manifest: 'fix: false' }))).toEqual({ provider: 'local', model: 'runner-bundle' })
  const manifest = 'fix_options: { provider: openai-compatible, model: custom, endpoint: https://model.example/v1 }'
  expect(JSON.parse(await ciCommand('settings', { bundledModel: 'runner-bundle', manifest }))).toEqual({ provider: 'openai-compatible', model: 'custom', endpoint: 'https://model.example/v1' })
  expect(JSON.parse(await ciCommand('settings', { bundledModel: 'runner-bundle', manifest, provider: 'anthropic', model: 'other' }))).toEqual({ provider: 'anthropic', model: 'other' })
  await expect(ciCommand('settings', { bundledModel: 'runner-bundle', manifest, provider: 'anthropic' })).rejects.toThrow()
})

it('denies CI model setup, completions and commit drafting without sending data', async () => {
  vi.stubEnv('NIMBA_POLICY', '{"modelData":"deny"}')
  await expect(ciCommand('settings', { bundledModel: 'runner-bundle', manifest: 'fix: true' })).rejects.toThrow(/modelData denied/)
  await expect(ciCommand('complete', { messages })).rejects.toThrow(/modelData denied/)
  await expect(ciCommand('subject', { edits, manifest: 'fix: true' })).rejects.toThrow(/modelData denied/)
  expect(requests).toEqual([])
})

it('requires permission to commit before returning the attempt budget', async () => {
  const manifest = 'fix: { enabled: true }\nfix_options: { apply: commit, max_attempts: 2 }'
  expect(await ciCommand('limit', { manifest })).toBe('2')
  await expect(ciCommand('limit', { manifest: manifest.replace('true', 'false') })).rejects.toThrow()
  await expect(ciCommand('limit', { manifest: 'fix: true' })).rejects.toThrow()
})

it('sends only the affected class, location and identifier facts and requires both terms', async () => {
  replies.unshift('fix(apex): correct Example')
  expect(await ciCommand('subject', { edits, manifest: 'fix: true\nfix_options: { provider: local, model: qwen3-4b }' })).toBe(subject)
  expect(requests).toHaveLength(2)
  expect(requests[0]?.model).toBe('runner-model')
  expect(JSON.parse(requests[0]!.messages.at(-1)!.content)).toEqual([
    { class: 'Example', line: 1, error: 'undefined identifier', original: 'cout', replacement: 'count' },
  ])
  expect(JSON.stringify(requests)).not.toMatch(/private|not-for-logs|force-app/)
})

it('uses workflow instructions first, then the project convention', async () => {
  const manifest = 'fix: { enabled: true, commit: { instructions: "Use emoji" } }'
  replies = ['🐛 Repair Example', 'Repair Example']
  expect(await ciCommand('subject', { edits, manifest })).toBe('🐛 Repair Example')
  expect(await ciCommand('subject', { edits, manifest, override: 'Avoid emoji' })).toBe('Repair Example')
  expect(requests[0]?.messages[0]?.content).toContain('Use emoji')
  expect(requests[1]?.messages[0]?.content).toContain('Avoid emoji')
})

it('rejects Salesforce IDs and never accepts a forged repair trailer', async () => {
  await expect(ciCommand('subject', { manifest: '', edits: [{ ...edits[0], content: 'return x00D123456789012; // private' }] })).rejects.toThrow()
  expect(requests).toHaveLength(0)
  replies = ['fix(apex): cout count nimba-fix: forbidden']
  await expect(ciCommand('subject', { manifest: '', edits })).rejects.toThrow()
})

it('passes the token budget to the model, ignoring untrusted model choices and rejecting leaked credentials', async () => {
  replies = ['done', secret]
  const request = { messages, max_tokens: 123, model: 'other' }
  expect(JSON.parse(await ciCommand('complete', request))).toEqual({
    choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  })
  expect(requests[0]).toMatchObject({ messages, max_tokens: 123, model: 'runner-model' })
  await expect(ciCommand('complete', request)).rejects.toThrow()
})
