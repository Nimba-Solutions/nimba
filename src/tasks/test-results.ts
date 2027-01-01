import type { TestOutcome } from './junit.js'

/** What a test used of the Apex limits, as Salesforce counts it. `LimitContext` says which set of limits applied. */
export type LimitUse = Record<keyof typeof limits, number> & { LimitContext: 'SYNC' | 'ASYNC' }

/** The most that a test may use of each limit, in a synchronous and an asynchronous transaction. */
const limits = {
  Soql: { label: 'Number of SOQL queries', SYNC: 100, ASYNC: 200 },
  Email: { label: 'Number of Email Invocations', SYNC: 10, ASYNC: 10 },
  AsyncCalls: { label: 'Number of future calls', SYNC: 50, ASYNC: 50 },
  DmlRows: { label: 'Number of DML rows', SYNC: 10_000, ASYNC: 10_000 },
  Cpu: { label: 'Maximum CPU time', SYNC: 10_000, ASYNC: 60_000 },
  QueryRows: { label: 'Number of query rows', SYNC: 50_000, ASYNC: 50_000 },
  Dml: { label: 'Number of DML statements', SYNC: 150, ASYNC: 150 },
  MobilePush: { label: 'Number of Mobile Apex push calls', SYNC: 10, ASYNC: 10 },
  Sosl: { label: 'Number of SOSL queries', SYNC: 20, ASYNC: 20 },
  Callouts: { label: 'Number of callouts', SYNC: 100, ASYNC: 100 },
}
export const limitFields = [...Object.keys(limits), 'LimitContext']

export const limitsOf = (use: LimitUse): TestOutcome['limits'] => Object.fromEntries(Object.entries(limits).map(([name, { label, ...allowed }]) =>
  [label, { used: use[name as keyof typeof limits], allowed: allowed[use.LimitContext] }]))

/** Test results as CumulusCI writes them in test_results.json, for the programs that read that file. */
export const testResultsJson = (results: readonly TestOutcome[]) => JSON.stringify(results.map(({ className, method, message, outcome, stackTrace, milliseconds, startedAt, limits = {} }) => ({
  Children: null, ClassName: className, Method: method, Message: message || null, Outcome: outcome, StackTrace: stackTrace || null,
  Stats: { duration: milliseconds, ...Object.fromEntries(Object.entries(limits).map(([label, use]) => [`TESTING_LIMITS: ${label}`, use])) },
  TestTimestamp: startedAt ?? null,
})), null, 4)
