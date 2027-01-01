import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { testFailure } from '../salesforce/diagnostics.js'
import { beginJob } from '../salesforce/jobs.js'
import { apexQueue, type QueueItem } from '../salesforce/jobs-status.js'
import { hasPackage } from '../metadata/namespace.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { coverageProblems } from './apex-coverage.js'
import { isFailure, junit, type TestOutcome } from './junit.js'
import { OrgTask } from './task.js'
import { limitFields, limitsOf, testResultsJson, type LimitUse } from './test-results.js'

type Options = {
  test_name_match?: List
  test_name_exclude?: List
  namespace?: string | null
  managed?: boolean
  test_suite_names?: List
  poll_interval?: number
  junit_output?: string
  json_output?: string
  verbose?: boolean
  retry_failures?: List
  retry_always?: boolean
  required_org_code_coverage_percent?: number | string
  required_per_class_code_coverage_percent?: number | string
}
type RunTestsRequest = Parameters<Org['connection']['tooling']['runTestsAsynchronous']>[0]
type ApexClass = { Id: string; Name: string }
type ResultRow = {
  ApexClassId: string; MethodName: string | null; Outcome: string; Message: string | null; StackTrace: string | null; RunTime: number | null
  TestTimestamp?: string; ApexTestResults?: { records: LimitUse[] } | null
}

const percent = { type: ['integer', 'string'] as ('integer' | 'string')[], minimum: 0, maximum: 100, pattern: '^(100|\\d{1,2})%?$' }
const toPercent = (value: number | string = 0) => Number(String(value).replace('%', ''))
const everyTest = '%_TEST%'

export class RunTests extends OrgTask<Options> {
  static override description = 'Run Apex tests, and fail when a test fails or coverage is too low.'
  static override optionsSchema: OptionSpecs = {
    test_name_match: { ...listOption('Names of the test classes to run. % matches any text.'), default: everyTest },
    test_name_exclude: listOption('Names of test classes to leave out. % matches any text.'),
    test_suite_names: listOption('Names of test suites in the org. Only their classes run, so leave test_name_match as it is.'),
    namespace: { type: ['string', 'null'], description: 'The namespace of the package that managed tests belong to.' },
    managed: { type: 'boolean', description: 'Run the tests of the installed package. Defaults to whether the org has the package of namespace.' },
    poll_interval: { type: 'number', minimum: 0, default: 1, description: 'Seconds between checks for results.' },
    junit_output: { type: 'string', default: 'test_results.xml', description: 'The JUnit file to write. Set it to an empty string to write none.' },
    json_output: { type: 'string', default: 'test_results.json', description: 'The JSON file to write, with the time and the Apex limits that each test used. Set it to an empty string to write none.' },
    verbose: { type: 'boolean', default: false, description: 'Log every test, with its outcome and time. Otherwise, only failures are logged.' },
    retry_failures: { ...listOption('Regular expressions. When every failure matches one, each failed test runs again by itself.') },
    retry_always: { type: 'boolean', default: false, description: 'Run every failed test again when any failure matches retry_failures.' },
    required_org_code_coverage_percent: { ...percent, description: 'The least coverage the org may have.' },
    required_per_class_code_coverage_percent: { ...percent, description: 'The least coverage each class may have.' },
  }
  static override outputs = {
    passed: { type: 'integer' as const, description: 'How many tests passed.' },
    skipped: { type: 'integer' as const, description: 'How many tests were skipped.' },
  }

  private patterns: RegExp[] = []

  protected override validate() {
    const { retry_failures, test_suite_names: suites, test_name_match: match } = this.options
    this.patterns = toList(retry_failures).map(pattern => new RegExp(pattern))
    if (toList(suites).length && toList(match).some(name => name !== everyTest)) {
      throw new NimbaError('INVALID_OPTIONS', 'Use either test_suite_names or test_name_match. The project may set one of them under test.')
    }
  }

  async execute(): Promise<TaskResult> {
    const { namespace, junit_output = 'test_results.xml', json_output = 'test_results.json' } = this.options
    const installed = !!namespace && await hasPackage(this.org, namespace)
    const suites = toList(this.options.test_suite_names)
    const classes = suites.length ? await this.classesOfSuites(suites) : await this.matchingClasses(this.options.managed ?? installed)
    if (!classes.size) {
      this.logger.warn(suites.length ? 'The test suites have no classes to run.' : 'No test class matches test_name_match.')
      return { success: true, data: { passed: 0, skipped: 0 } }
    }
    const first = await this.runQueued(classes, { classids: [...classes.keys()].join(',') })
    const results = await this.retry(await this.nameTests(first, classes), classes)
    for (const [file, content] of [[junit_output, junit], [json_output, testResultsJson]] as const) {
      if (file && !this.ctx.background) await writeFile(resolve(this.ctx.projectDir, file), content(results))
    }
    if (this.options.verbose) this.logEach(results)
    const failed = results.filter(isFailure)
    if (failed.length) {
      throw new NimbaError('TESTS_FAILED', [`${failed.length} of ${results.length} tests failed.`,
        ...failed.map(({ className, method, message, stackTrace }) => [`${className}.${method}: ${message}`, stackTrace].filter(Boolean).join('\n'))].join('\n'),
      { diagnostic: failed.map(({ className, method }) => testFailure(className, method)) })
    }
    const [orgPercent, classPercent] = [toPercent(this.options.required_org_code_coverage_percent), toPercent(this.options.required_per_class_code_coverage_percent)]
    if (installed && (orgPercent || classPercent)) this.logger.warn('Coverage was not checked, because the org has the managed package.')
    const problems = installed ? [] : await coverageProblems(this.org, { orgPercent, classPercent })
    if (problems.length) throw new NimbaError('COVERAGE_TOO_LOW', problems.join('\n'))
    const passed = results.filter(({ outcome }) => outcome === 'Pass').length
    this.logger.info(`${passed} tests passed.`)
    return { success: true, data: { passed, skipped: results.length - passed } }
  }

  /** The names of the matching test classes, by ID. */
  private async matchingClasses(managed: boolean): Promise<Map<string, string>> {
    const { namespace, test_name_match: match } = this.options
    if (managed && !namespace) throw new NimbaError('INVALID_OPTIONS', 'Set namespace to run the tests of a managed package.')
    const owner = managed ? namespace : this.org.namespace
    const included = toList(match).map(name => `Name LIKE ${quote(name)}`)
    return this.classes([`NamespacePrefix = ${owner ? quote(owner) : 'null'}`, ...included.length ? [`(${included.join(' OR ')})`] : []])
  }

  /** The classes that test suites name, whatever their namespace. */
  private async classesOfSuites(names: readonly string[]): Promise<Map<string, string>> {
    const suites = await this.org.query<{ Id: string; TestSuiteName: string }>(
      `SELECT Id, TestSuiteName FROM ApexTestSuite WHERE TestSuiteName IN (${quoteAll(names)})`, { tooling: true })
    const found = new Set(suites.map(({ TestSuiteName }) => TestSuiteName.toLowerCase()))
    const missing = names.filter(name => !found.has(name.toLowerCase()))
    if (missing.length) throw new NimbaError('TEST_SUITE_NOT_FOUND', `The org has no test suite named ${missing.join(', ')}.`)
    return this.classes([`Id IN (SELECT ApexClassId FROM TestSuiteMembership WHERE ApexTestSuiteId IN (${quoteAll(suites.map(({ Id }) => Id))}))`])
  }

  private async classes(conditions: readonly string[]): Promise<Map<string, string>> {
    const excluded = toList(this.options.test_name_exclude).map(name => `(NOT Name LIKE ${quote(name)})`)
    const rows = await this.org.query<ApexClass>(`SELECT Id, Name FROM ApexClass WHERE ${[...conditions, ...excluded].join(' AND ')}`, { tooling: true })
    return new Map(rows.map(({ Id, Name }) => [Id, Name]))
  }

  private logEach(results: readonly TestOutcome[]) {
    for (const [name, tests] of [...Map.groupBy(results, ({ className }) => className)].sort(([a], [b]) => a.localeCompare(b))) {
      this.logger.info(`Class: ${name}`)
      for (const { outcome, method, milliseconds } of tests.toSorted((a, b) => (a.method ?? '').localeCompare(b.method ?? ''))) {
        this.logger.info(`  ${outcome}: ${method ?? 'the whole class'} (${milliseconds} ms)`)
      }
    }
  }

  /** Queue tests, wait for them, and return every outcome. */
  private async runQueued(classes: ReadonlyMap<string, string>, request: RunTestsRequest): Promise<TestOutcome[]> {
    const tracking = await beginJob(this.org, 'apex')
    const job = await this.org.connection.tooling.runTestsAsynchronous(request)
    if (!job) throw new NimbaError('TESTS_NOT_QUEUED', 'Salesforce did not queue the tests.')
    await tracking?.accepted(job)
    const queue = await this.finish(job)
    const rows = await this.org.query<ResultRow>(
      `SELECT ApexClassId, MethodName, Outcome, Message, StackTrace, RunTime, TestTimestamp, (SELECT ${limitFields.join(', ')} FROM ApexTestResults) FROM ApexTestResult WHERE AsyncApexJobId = ${quote(job)}`, { tooling: true })
    const outcomes = rows.map((row): TestOutcome => {
      const [use] = row.ApexTestResults?.records ?? []
      return {
        classId: row.ApexClassId, className: classes.get(row.ApexClassId) ?? row.ApexClassId, method: row.MethodName, outcome: row.Outcome,
        message: row.Message ?? '', stackTrace: row.StackTrace ?? '', milliseconds: row.RunTime ?? 0, startedAt: row.TestTimestamp, ...use && { limits: limitsOf(use) },
      }
    })
    // A lock can stop a class with no failed result to show for it.
    const stopped = queue.filter(item => item.Status !== 'Completed'
      && !outcomes.some(outcome => outcome.classId === item.ApexClassId && isFailure(outcome)))
    if (outcomes.length || stopped.length) await tracking?.finish(!stopped.length && !outcomes.some(isFailure))
    return [...outcomes, ...stopped.map((item): TestOutcome => ({
      classId: item.ApexClassId, className: classes.get(item.ApexClassId) ?? item.ApexClassId, method: null, outcome: 'Fail', stopped: true,
      message: item.ExtendedStatus ?? `The class ended as ${item.Status}.`, stackTrace: '', milliseconds: 0,
    }))]
  }

  private async finish(job: string): Promise<QueueItem[]> {
    for (;;) {
      const { queue, done } = await apexQueue(this.org, job)
      this.logger.info(`${done} of ${queue.length} test classes finished.`)
      if (done === queue.length) return queue
      await sleep((this.options.poll_interval ?? 1) * 1000, undefined, { signal: this.ctx.signal })
    }
  }

  /** Salesforce sometimes gives a result without the name of its test. Such a class runs again once, by itself. */
  private async nameTests(results: TestOutcome[], classes: ReadonlyMap<string, string>): Promise<TestOutcome[]> {
    let latest = results
    for (const classId of new Set(results.filter(({ method, stopped }) => method === null && !stopped).map(outcome => outcome.classId))) {
      this.logger.warn(`Running ${classes.get(classId)} again, because Salesforce did not name one of its tests.`)
      latest = [...latest.filter(old => old.classId !== classId), ...await this.runQueued(classes, { tests: [{ classId }] })]
    }
    return latest
  }

  /** Run failed tests again one at a time, when the failures look like the ones `retry_failures` describes. */
  private async retry(results: TestOutcome[], classes: ReadonlyMap<string, string>): Promise<TestOutcome[]> {
    const failed = results.filter(isFailure)
    const matching = failed.filter(({ message, stackTrace }) => this.patterns.some(pattern => pattern.test(message) || pattern.test(stackTrace)))
    if (!matching.length || matching.length < failed.length && !this.options.retry_always) return results
    this.logger.warn(`Running ${failed.length} failed tests again.`)
    let latest = results
    for (const { classId, method } of failed) {
      const again = await this.runQueued(classes, { tests: [{ classId, ...method !== null && { testMethods: [method] } }] })
      const replaced = new Set(again.map(outcome => outcome.method))
      latest = [...latest.filter(old => old.classId !== classId || old.method !== method && !replaced.has(old.method)), ...again]
    }
    return latest
  }
}
