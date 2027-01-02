import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recoverReport } from '../src/recovery/command.js'
import { groundRepair } from '../src/recovery/grounding.js'
import * as host from '../src/recovery/host.js'

let root: string
const path = 'force-app/main/default/classes/Counter.cls'
const signal = new AbortController().signal
const evidence = [{ id: 'E1', phase: 'execution' as const, step: '1', code: 'DEPLOY_FAILED' as const, location: { path, line: 1 } }]
const write = (name: string, body: string) => writeFileSync(join(root, name), body)
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const options = () => ({ source: root, patch: join(root, 'result.patch') })

beforeEach(() => {
  vi.stubEnv('NIMBA_POLICY', '{"metadataCache":"deny"}')
  vi.stubEnv('NIMBA_AI_MODE', undefined)
  root = mkdtempSync(join(tmpdir(), 'nimba-fix-'))
  mkdirSync(join(root, 'force-app/main/default/classes'), { recursive: true })
  write('sfdx-project.json', JSON.stringify({ packageDirectories: [
    { path: 'force-app', package: 'PrivatePackage' }, { path: 'extra' },
  ] }))
  mkdirSync(join(root, 'extra/classes'), { recursive: true })
  write('extra/classes/Foreign.cls', 'public class Foreign { Counter obj; }')
  write(path, 'public class Counter extends BaseCounter {}')
  write(path.replace('Counter', 'BaseCounter'), 'public virtual class BaseCounter { /* privateBase */ }')
  write(path.replace('Counter', 'Caller'), 'public class Caller { Counter obj; /* privateCaller */ }')
  write(path.replace('Counter', 'Other'), 'public class Other {}')
  write(path.replace('Counter', 'ghp_privateKey'), 'public class ghp_privateKey { Counter obj; }')
  git('init', '-q', '--object-format=sha1')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  const head = git('rev-parse', 'HEAD')
  write('failure.json', JSON.stringify({ version: 1, flow: 'ci_validate_source', outcome: 'failed', cleanup: 'passed',
    revision: { head, base: head, tested: head }, run: { repository: 'test/test', id: '1', attempt: 1, job: 'source' }, evidence }))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function model() {
  const replies = [{ summary: 'Unknown identifier', evidence: ['E1'], next: 'propose' }, { head: git('rev-parse', 'HEAD'), edits: [] }]
  const complete = vi.fn(async (_request: unknown) => ({ text: JSON.stringify(replies.shift()) }))
  vi.spyOn(host, 'recoveryProvider').mockReturnValue({ complete })
  return complete
}

it('sends only relevant local identifiers to both prompts without extra requests', async () => {
  const complete = model()
  const result = await recoverReport(join(root, 'failure.json'), options(), signal)
  expect(result.requests).toBe(2)
  for (const call of complete.mock.calls) {
    const body = JSON.stringify(call)
    expect(body).toContain('localMetadata')
    expect(body).toContain('BaseCounter')
    expect(body).toContain('Caller')
    expect(body).not.toMatch(/privateBase|privateCaller|PrivatePackage|Other|ghp_privateKey|Foreign/)
  }
  expect(JSON.stringify(result)).not.toContain('localMetadata')
})

it('keeps report analysis and stale checkouts diagnostic-only', async () => {
  const complete = model()
  await recoverReport(join(root, 'failure.json'), {}, signal)
  expect(JSON.stringify(complete.mock.calls)).not.toMatch(/localMetadata|BaseCounter|Caller/)
  const head = git('rev-parse', 'HEAD')
  write(path, 'public class Counter {}')
  expect(await groundRepair(root, head, evidence, signal)).toBe(evidence)
  await expect(groundRepair(root, head, evidence, AbortSignal.abort())).rejects.toThrow()
})

it('flags omissions and tolerates a missing index without disclosing errors', async () => {
  const head = git('rev-parse', 'HEAD')
  const facts = await groundRepair(root, head, evidence, signal)
  expect(facts[0]).toMatchObject({ localMetadata: {
    uses: { examples: [{ type: 'ApexClass', name: 'BaseCounter' }], truncated: false },
    usedBy: { examples: [{ type: 'ApexClass', name: 'Caller' }], truncated: true },
  } })
  write('sfdx-project.json', 'invalid')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Broken manifest')
  expect(await groundRepair(root, git('rev-parse', 'HEAD'), evidence, signal)).toBe(evidence)
})
