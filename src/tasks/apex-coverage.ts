import type { Org } from '../salesforce/org.js'

export type CoverageRule = { orgPercent: number; classPercent: number }
type ClassCoverage = { ApexClassOrTrigger: { Name: string } | null; NumLinesCovered: number; NumLinesUncovered: number }

/** What falls short of the required Apex coverage, one line for each. */
export async function coverageProblems(org: Org, { orgPercent, classPercent }: CoverageRule): Promise<string[]> {
  const problems: string[] = []
  if (orgPercent) {
    const [row] = await org.query<{ PercentCovered: number }>('SELECT PercentCovered FROM ApexOrgWideCoverage', { tooling: true })
    const covered = row?.PercentCovered ?? 0
    if (covered < orgPercent) problems.push(`The org has ${covered}% coverage and needs ${orgPercent}%.`)
  }
  if (classPercent) {
    const rows = await org.query<ClassCoverage>(
      'SELECT ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered FROM ApexCodeCoverageAggregate ORDER BY ApexClassOrTrigger.Name', { tooling: true })
    for (const { ApexClassOrTrigger: code, NumLinesCovered: covered, NumLinesUncovered: uncovered } of rows) {
      const percent = 100 * covered / (covered + uncovered)
      if (percent < classPercent) problems.push(`${code?.Name} has ${percent.toFixed(2)}% coverage and needs ${classPercent}%.`)
    }
  }
  return problems
}
