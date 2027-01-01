import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recoverCommand } from '../src/cli/recover.js'

vi.mock('../src/daemon/client.js', () => ({
  invoke: async (_root: string, { file, flags }: { file: string; flags: object }, { signal }: { signal: AbortSignal }) =>
    (await import('../src/recovery/command.js')).recoverReport(file, flags, signal),
}))

const path = 'force-app/main/default/classes/AccountService.cls'
const text = 'public class AccountService {\n  Integer count = missing;\n}\n'
const diagnosis = { summary: 'Correct the missing variable.', evidence: ['E1'], next: 'propose' }
let root: string
let file: string
let replies: unknown[]
let messages: string[]
let output: string
let program: Command
let report: ReturnType<typeof fixture>

function fixture() {
  return { version: 1, flow: 'ci_validate_source', outcome: 'failed', cleanup: 'passed',
    run: { repository: 'example/private', id: '1234', attempt: 1, job: 'source' },
    revision: { head: 'a'.repeat(40), base: 'b'.repeat(40), tested: 'c'.repeat(40) },
    evidence: [{ id: 'E1', phase: 'execution', step: '2/2', task: 'deploy', code: 'DEPLOY_FAILED',
      location: { path, line: 2 }, missingSymbol: 'missing' }] }
}

const server = createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  messages.push(body)
  response.writeHead(request.url === '/v1/chat/completions' ? 200 : 404, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(replies.shift()) }, finish_reason: 'stop' }] }))
})

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'nimba-recover-'))
  file = join(root, 'failure.json')
  report = fixture()
  replies = [diagnosis]
  messages = []
  output = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true })
  program = new Command()
  recoverCommand(program)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error()
  vi.stubEnv('NIMBA_AI_ENDPOINT', 'http://127.0.0.1:' + addr.port + '/v1')
  vi.stubEnv('NIMBA_AI_PROVIDER', 'openai-compatible')
  vi.stubEnv('NIMBA_AI_MODEL', 'local')
  vi.stubEnv('NIMBA_AI_KEY', '')
  vi.stubEnv('NIMBA_AI_MODE', '')
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(root, { recursive: true, force: true })
})

async function run(...args: string[]) {
  writeFileSync(file, JSON.stringify(report))
  await program.parseAsync(['recover', file, '--json', ...args], { from: 'user' })
  return JSON.parse(output)
}

it('sends only the facts to a compatible endpoint and follows a trusted flow override', async () => {
  const config = join(root, 'trusted.yml')
  writeFileSync(config, 'fix_options: {diagnose: triage}\nflows: {triage: {steps: {1: {task: expert}}}}\nagents: {expert: {system: Check local naming}}')
  expect(await run('--config', config)).toMatchObject({ ...diagnosis, requests: 1, outcome: 'diagnosed' })
  expect(messages).toHaveLength(1)
  expect(messages[0]).toContain('Check local naming')
  expect(messages[0]).toContain('DEPLOY_FAILED')
  expect(messages[0]).not.toContain('example/private')
  expect(messages[0]).not.toContain(report.revision.head)
})

it('accepts hexadecimal revisions containing 00d while blocking org IDs in diagnostics', async () => {
  report.revision.head = 'f00d' + 'a'.repeat(36)
  expect(await run()).toMatchObject({ outcome: 'diagnosed' })
  report.evidence[0]!.missingSymbol = 'prefix00D123456789012'
  await expect(run()).rejects.toThrow('version 1')
  expect(messages).toHaveLength(1)
})

it('accepts a project attempt budget above three without making extra calls for analysis', async () => {
  const config = join(root, 'trusted.yml')
  writeFileSync(config, 'fix_options: {max_attempts: 21}')
  expect(await run('--config', config)).toMatchObject({ outcome: 'diagnosed', requests: 1 })
  expect(messages).toHaveLength(1)
})

it('blocks incomplete cleanup and rejects unknown fields before inference', async () => {
  report.cleanup = 'unknown'
  expect(await run()).toMatchObject({ outcome: 'blocked', requests: 0 })
  Object.assign(report, { log: 'sensitive' })
  await expect(run()).rejects.toThrow('version 1')
  expect(messages).toHaveLength(0)
})

it('keeps the model reply out of errors when a citation is invalid', async () => {
  replies = [{ ...diagnosis, summary: 'private content', evidence: ['E2'] }]
  await expect(run()).rejects.toThrow('Recovery stopped')
  expect(output).toBe('')
})

it('returns a usable unverified patch without modifying the source or disclosing it in stdout', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false')
  mkdirSync(join(root, 'force-app/main/default/classes'), { recursive: true })
  writeFileSync(join(root, path), text)
  git('add', 'force-app')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  const head = report.revision.head = git('rev-parse', 'HEAD')
  const originalBlob = git('rev-parse', 'HEAD:' + path)
  replies.push({ head, edits: [{ path, originalBlob, firstLine: 2, lastLine: 2, replacement: '  Integer count = 0;' }] })
  const patch = join(root, 'fix.patch')
  expect(await run('--source', root, '--patch', patch)).toMatchObject({ outcome: 'unverified', requests: 2 })
  expect(messages[0]).not.toContain('public class')
  expect(messages[1]).toContain('public class')
  expect(output).not.toContain('Integer count')
  git('apply', '--check', patch)
  expect(git('diff')).toBe('')
})
