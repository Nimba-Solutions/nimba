/** `method` is null when a class failed before Salesforce could say which test it was running. `limits` holds what the test used of each Apex limit. */
export type TestOutcome = {
  classId: string; className: string; method: string | null
  outcome: string; message: string; stackTrace: string; milliseconds: number
  /** Whether Salesforce stopped the class, and gave no result for it. */
  stopped?: boolean
  startedAt?: string; limits?: Record<string, { used: number; allowed: number }>
}
export const isFailure = ({ outcome }: TestOutcome) => outcome !== 'Pass' && outcome !== 'Skip'

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;' }
const escape = (text: string) => text.replace(/[&<>"\n]/g, character => entities[character]!)
  // XML has no way to write the other control characters.
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')

/** Test results as a JUnit file, which counts time in seconds. */
export function junit(results: readonly TestOutcome[]): string {
  const cases = results.map(result => {
    const { className, method, outcome, message, stackTrace, milliseconds } = result
    const detail = isFailure(result) ? `<failure type="${escape(outcome)}" message="${escape(message)}">${escape(stackTrace)}</failure>`
      : outcome === 'Skip' ? '<skipped/>' : ''
    return `  <testcase classname="${escape(className)}" name="${escape(method ?? className)}" time="${milliseconds / 1000}">${detail}</testcase>\n`
  })
  const count = (matches: (result: TestOutcome) => boolean) => results.filter(matches).length
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<testsuite name="Apex" tests="${results.length}" failures="${count(isFailure)}" skipped="${count(({ outcome }) => outcome === 'Skip')}">\n${cases.join('')}</testsuite>\n`
}
