import { NimbaError } from '../errors.js'
import { steadyFetch } from '../network.js'

const reports = 'https://developer.salesforce.com/docs/success/metadata-coverage-report/references/coverage-report'
const report = (folder: string) => steadyFetch(`${reports}/${folder}metadata-coverage-report.md`)

/** The metadata types that the Metadata API supports and source tracking does not, by Salesforce's coverage report for an API version. */
export async function untrackedTypes(version: string): Promise<string[]> {
  let response = await report(`v${version}/`)
  // The newest version is the one with no number in its address.
  if (response.status === 404 && (await report(`v${Number(version) - 1}.0/`)).ok) response = await report('')
  if (!response.ok) throw new NimbaError('COVERAGE_UNAVAILABLE', `Salesforce has no metadata coverage report for API version ${version} (HTTP ${response.status}).`)
  const [header = [], , ...rows] = (await response.text()).split('\n').filter(line => line.startsWith('|')).map(line => line.split('|').map(cell => cell.trim()))
  const [api, tracking] = [header.indexOf('Metadata API'), header.indexOf('Source Tracking')]
  if (api < 0 || tracking < 0) throw new NimbaError('COVERAGE_UNAVAILABLE', "Nimba cannot read Salesforce's metadata coverage report. Its columns have changed.")
  return rows.filter(row => row[api] && !row[tracking]).map(([, name = '']) => /^\[(\w+)\]/.exec(name)?.[1] ?? name)
}
