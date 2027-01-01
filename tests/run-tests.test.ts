import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { RunTests } from '../src/tasks/run-tests.js'
import { localOrg, records } from './server.js'

let project: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { project = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => { await rm(project, { recursive: true, force: true }); await close() })

const row = (MethodName: string | null, Outcome = 'Pass', Message = '') => ({ ApexClassId: '01pA', MethodName, Outcome, Message, StackTrace: null, RunTime: 1500 })
const locked = 'UNABLE_TO_LOCK_ROW'

/** `runs` holds the result rows of each test run, in order. */
async function runTests(runs: object[][], options: object = {}, { status = 'Completed', installed = [] as string[], coverage = 80 } = {}) {
  let run = -1
  const server = await localOrg(({ soql, method }) => {
    if (method === 'POST') return `707${++run}`
    if (soql?.includes('FROM InstalledSubscriberPackage')) return records(...installed.map(NamespacePrefix => ({ SubscriberPackage: { NamespacePrefix }, SubscriberPackageVersion: {} })))
    if (soql?.includes('FROM ApexTestSuite ')) return records({ Id: '05FA', TestSuiteName: 'Smoke' })
    if (soql?.includes('FROM ApexClass ')) return records({ Id: '01pA', Name: 'A_TEST' })
    if (soql?.includes('FROM ApexTestQueueItem')) return records({ ApexClassId: '01pA', Status: run === 0 ? status : 'Completed', ExtendedStatus: locked })
    if (soql?.includes('FROM ApexTestResult')) return records(...runs[run]!)
    if (soql?.includes('FROM ApexOrgWideCoverage')) return records({ PercentCovered: coverage })
    return records({ ApexClassOrTrigger: { Name: 'Low' }, NumLinesCovered: 1, NumLinesUncovered: 3 })
  })
  close = server.close
  const logged: string[] = []
  const log = (text: string) => { logged.push(text) }
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger }
  const result = await new RunTests({ projectDir: project, org: server.org, logger } as never, { poll_interval: 0, ...options }).run()
  return {
    result, logged, queued: server.received.filter(request => request.method === 'POST').map(request => request.body),
    soql: server.received.flatMap(request => request.soql ?? []), junit: () => readFile(join(project, 'test_results.xml'), 'utf8'),
  }
}

it('selects classes by pattern and by the namespace of an installed package', async () => {
  const { result, soql, queued } = await runTests([[row('a'), row('b', 'Skip')]],
    { test_name_match: 'A%, B%', test_name_exclude: 'AB%', namespace: 'ns' }, { installed: ['ns'] })
  expect(result).toMatchObject({ success: true, data: { passed: 1, skipped: 1 } })
  expect(soql).toContain("SELECT Id, Name FROM ApexClass WHERE NamespacePrefix = 'ns' AND (Name LIKE 'A%' OR Name LIKE 'B%') AND (NOT Name LIKE 'AB%')")
  expect(queued).toEqual([{ classids: '01pA' }])
})

it('runs the classes of test suites, and refuses a suite that the org lacks', async () => {
  const { result, soql } = await runTests([[row('a')]], { test_name_match: '%_TEST%', test_suite_names: 'smoke', test_name_exclude: 'AB%' })
  expect(result.success).toBe(true)
  expect(soql).toContain("SELECT Id, Name FROM ApexClass WHERE Id IN (SELECT ApexClassId FROM TestSuiteMembership WHERE ApexTestSuiteId IN ('05FA')) AND (NOT Name LIKE 'AB%')")
  await close()
  const missing = await runTests([], { test_suite_names: 'Smoke, Nightly' })
  expect(missing.result.error).toMatchObject({ code: 'TEST_SUITE_NOT_FOUND', message: expect.stringMatching(/named Nightly\.$/) })
  expect(missing.queued).toEqual([])
  await close()
  expect((await runTests([], { test_suite_names: 'Smoke', test_name_match: 'A%' })).result.error).toMatchObject({ code: 'INVALID_OPTIONS' })
})

it('writes the time and the Apex limits of each test as JSON, and logs every test when verbose', async () => {
  const use = { Soql: 3, Email: 0, AsyncCalls: 0, DmlRows: 0, Cpu: 40, QueryRows: 0, Dml: 0, MobilePush: 0, Sosl: 0, Callouts: 0, LimitContext: 'ASYNC' }
  const { logged } = await runTests([[{ ...row('b'), TestTimestamp: '2026-12-24T07:00:00.000+0000', ApexTestResults: { records: [use] } }, row('a')]], { verbose: true })
  const [first] = JSON.parse(await readFile(join(project, 'test_results.json'), 'utf8'))
  expect(first).toMatchObject({ Children: null, ClassName: 'A_TEST', Method: 'b', Message: null, Outcome: 'Pass', StackTrace: null, TestTimestamp: '2026-12-24T07:00:00.000+0000' })
  expect(first.Stats).toMatchObject({ duration: 1500, 'TESTING_LIMITS: Number of SOQL queries': { used: 3, allowed: 200 }, 'TESTING_LIMITS: Maximum CPU time': { used: 40, allowed: 60_000 } })
  expect(logged.join('\n')).toContain('Class: A_TEST\n  Pass: a (1500 ms)\n  Pass: b (1500 ms)')
})

it('runs a class again when Salesforce does not name one of its tests', async () => {
  const { result, queued } = await runTests([[row(null), row('a')], [row('a'), row('b')]])
  expect(queued[1]).toEqual({ tests: [{ classId: '01pA' }] })
  expect(result).toMatchObject({ success: true, data: { passed: 2 } })
})

it('fails with each failure, and writes them to a JUnit file', async () => {
  const { result, junit } = await runTests([[row('a'), row('b', 'Fail', 'Expected <1> & "2"')]])
  expect(result.error).toMatchObject({ code: 'TESTS_FAILED', message: expect.stringContaining('A_TEST.b: Expected <1>') })
  expect(result.error).toHaveProperty('diagnostic', [{ code: 'TESTS_FAILED', test: 'A_TEST.b' }])
  expect(await junit()).toContain('tests="2" failures="1" skipped="0"')
  expect(await junit()).toContain('<testcase classname="A_TEST" name="b" time="1.5"><failure type="Fail" message="Expected &lt;1&gt; &amp; &quot;2&quot;">')
})

it('runs failed tests again only when every failure matches, or when retry_always is set', async () => {
  const mixed = [row('a', 'Fail', locked), row('b', 'Fail', 'Assertion Failed')]
  const once = await runTests([[mixed[0]!], [row('a')]], { retry_failures: [locked] })
  expect(once.result).toMatchObject({ success: true, data: { passed: 1 } })
  expect(once.queued[1]).toEqual({ tests: [{ classId: '01pA', testMethods: ['a'] }] })
  await close()
  const never = await runTests([mixed], { retry_failures: [locked] })
  expect(never.result.error).toMatchObject({ code: 'TESTS_FAILED' })
  expect(never.queued).toHaveLength(1)
  await close()
  const always = await runTests([mixed, [row('a')], [mixed[1]!]], { retry_failures: [locked], retry_always: true })
  expect(always.result.error?.message).toContain('1 of 2 tests failed.')
})

it('counts a class that Salesforce stopped as a failure, and runs the whole class again', async () => {
  const stopped = await runTests([[row('a')]], {}, { status: 'Failed' })
  expect(stopped.result.error?.message).toContain(locked)
  await close()
  const again = await runTests([[row('a')], [row('a'), row('b')]], { retry_failures: [locked] }, { status: 'Failed' })
  expect(again.queued[1]).toEqual({ tests: [{ classId: '01pA' }] })
  expect(again.result).toMatchObject({ success: true, data: { passed: 2 } })
})

it('fails when the org or a class has too little coverage', async () => {
  const { result } = await runTests([[row('a')]], { required_org_code_coverage_percent: '90%', required_per_class_code_coverage_percent: 75 })
  expect(result.error).toMatchObject({ code: 'COVERAGE_TOO_LOW', message: 'The org has 80% coverage and needs 90%.\nLow has 25.00% coverage and needs 75%.' })
})
