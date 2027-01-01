import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowRunResult, FlowStepResult } from '@db-lyon/flowkit'
import type { Verification } from '@db-lyon/flowkit/recovery'
import { NimbaError, type Diagnostic } from '../errors.js'
import { Project } from '../project.js'
import { eligible, type VerificationReport } from './evidence.js'

const classes = 'force-app/main/default/classes/'
const descriptor = /^(?:<\?xml version="1\.0" encoding="UTF-8"\?>\s*)?<ApexClass xmlns="http:\/\/soap\.sforce\.com\/2006\/04\/metadata">\s*<apiVersion>\d{2}\.0<\/apiVersion>\s*<status>Active<\/status>\s*<\/ApexClass>$/
const blocked = { kind: 'blocked' } as const

// Recheck the entire post-edit snapshot before creating a directory or contacting the Dev Hub.
function testClasses(files: Map<string, string>) {
  if (!files.size || files.size > 256 || files.size % 2) return
  const names = new Set<string>()
  const tests: string[] = []
  let bytes = 0
  for (const [path, text] of files) {
    bytes += Buffer.byteLength(text)
    if (bytes > 2 * 1024 * 1024 || !path.startsWith(classes) || !text.trim() || !text.isWellFormed()
      || /\0|%%%NAMESPACE|___NAMESPACE/.test(text + path)) return
    const match = /^([a-zA-Z]\w{0,79})\.cls(-meta\.xml)?$/.exec(path.slice(classes.length))
    if (!match || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(match[1]!)) return
    const name = match[1]!
    if (match[2]) {
      if (!descriptor.test(text.trim()) || !files.has(classes + name + '.cls')) return
    } else {
      if (!files.has(path + '-meta.xml') || names.has(name.toLowerCase())) return
      names.add(name.toLowerCase())
      if (/\bisTest\b|\btestMethod\b/i.test(text)) tests.push(name)
    }
  }
  return tests.length ? tests : undefined
}

function matches(diagnostic: Diagnostic, fact: VerificationReport['evidence'][number], task: string) {
  if (fact.phase !== 'execution' || fact.task && fact.task !== task) return false
  if (diagnostic.code === 'TESTS_FAILED' && fact.code === diagnostic.code) {
    return !!fact.test && diagnostic.test === fact.test
  }
  if (diagnostic.code !== 'DEPLOY_FAILED' || fact.code !== diagnostic.code) return false
  const location = diagnostic.location
  return !!(fact.component || fact.location)
    && (!fact.component || fact.component === diagnostic.component)
    && (!fact.missingSymbol || fact.missingSymbol === diagnostic.missingSymbol)
    && (!fact.location || !!location && (fact.location.path === location.path || fact.location.path === 'force-app/main/default/' + location.path)
      && (!fact.location.line || fact.location.line === location.line))
}

function verdict(result: FlowRunResult, report: VerificationReport, count: number): Verification {
  const tasks: FlowStepResult[] = []
  function visit(steps: FlowStepResult[]) {
    for (const step of steps) {
      if (step.type === 'task' && !step.skipped) tasks.push(step)
      if (step.nestedSteps) visit(step.nestedSteps)
    }
  }
  visit(result.steps)
  if (result.hookErrors?.length || tasks.some(step => step.ignoredFailure)) return blocked
  const failed = tasks.filter(step => !step.result?.success)
  if (!result.success) {
    const error = failed[0]?.result?.error
    if (failed.length !== 1 || !(error instanceof NimbaError) || !error.diagnostic?.length || error.diagnostic.length > 32) return blocked
    const ids = new Set<string>()
    for (const item of error.diagnostic) {
      const fact = report.evidence.find(f => matches(item, f, failed[0]!.name))
      if (!fact || failed[0]!.name !== (fact.code === 'DEPLOY_FAILED' ? 'deploy' : 'run_tests')) return blocked
      ids.add(fact.id)
    }
    return { kind: 'failed', failures: [...ids] }
  }
  const deployed = tasks.find(step => step.name === 'deploy')?.result?.data
  const tests = tasks.find(step => step.name === 'run_tests')?.result?.data
  if (failed.length || !deployed?.deploy_id || deployed.components !== count || tests?.skipped !== 0
    || typeof tests.passed !== 'number' || !Number.isSafeInteger(tests.passed) || tests.passed <= 0) return blocked
  return { kind: 'passed', checks: ['deploy', 'run_tests'] }
}

/** Only the trusted verifier calls this function after approval. Never load the candidate's project. */
export async function verifyApex(files: Map<string, string>, report: VerificationReport, signal: AbortSignal): Promise<Verification> {
  if (signal.aborted || !eligible(report)) return blocked
  const snapshot = new Map(files)
  const tests = testClasses(snapshot)
  if (!tests) return blocked
  const dir = await mkdtemp(join(tmpdir(), 'nimba-verify-'))
  const name = 'verify-' + randomUUID()
  let project: Project | undefined
  let result: Verification = blocked
  try {
    await mkdir(join(dir, classes), { recursive: true })
    await mkdir(join(dir, 'orgs'))
    const write = (name: string, value: string) => writeFile(join(dir, name), value, { flag: 'wx', mode: 0o600 })
    for (const [path, text] of snapshot) await write(path, text)
    await write('orgs/' + name + '.json', JSON.stringify({ orgName: 'Apex verification', edition: 'Developer' }))
    await write('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '63.0' }))
    await write('nimba.yml', JSON.stringify({
      project: { name: 'Verification', source_format: 'sfdx', package: { directory: 'force-app' }, test: { name_match: tests } },
      orgs: { scratch: { [name]: { days: 1 } } }, writes: { scratch: 'allow', production: 'deny', sandbox: 'deny' },
    }))
    signal.throwIfAborted()
    const temporary = await Project.load(dir)
    if (temporary.orgs.list().find(entry => entry.name === name)?.state !== 'not created') return blocked
    signal.throwIfAborted()
    project = temporary
    const org = await project.orgs.create(name, { signal })
    signal.throwIfAborted()
    const flow = await project.runFlow('ci_validate_source', { run_tests: { required_org_code_coverage_percent: 75 } }, {
      org: org.username, signal,
      progress: { connected(_, identity) {
        if (identity.kind !== 'scratch' || identity.orgId.slice(0, 15) !== org.orgId.slice(0, 15)) {
          throw new Error('Verification requires the newly created scratch org.')
        }
      } },
    })
    result = verdict(flow, report, snapshot.size / 2)
  } catch {
    result = blocked
  } finally {
    try {
      const record = project?.orgs.list().find(entry => entry.name === name)
      if (project && record && !record.isGlobal && ['creating', 'created', 'expired'].includes(record.state)) {
        await project.orgs.delete(name, { signal: AbortSignal.timeout(120_000) })
      } else result = blocked
    } catch {
      result = blocked
    }
    await rm(dir, { recursive: true, force: true })
  }
  return signal.aborted ? blocked : result
}
