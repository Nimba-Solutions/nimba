import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Logger } from '@db-lyon/flowkit'
import type { Duration } from '@salesforce/kit'
import type { DeployMessage, MetadataApiDeploy, MetadataApiDeployOptions, RetrieveResult } from '@salesforce/source-deploy-retrieve'
import { NimbaError } from '../errors.js'
import { noTimeLimit } from '../options.js'
import { componentFailure, testFailure } from '../salesforce/diagnostics.js'
import { beginJob } from '../salesforce/jobs.js'
import type { Org } from '../salesforce/org.js'
import type { Members } from './xml.js'

export async function inTemporaryFolder<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-package-'))
  try {
    return await use(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** Wait for a deploy or a retrieve. The library would give up after an hour, while Salesforce goes on. */
export async function finished<Result>(transfer: { pollStatus(options: { timeout: Duration }): Promise<Result> }): Promise<Result> {
  const { Duration } = await import('@salesforce/kit')
  return transfer.pollStatus({ timeout: Duration.milliseconds(noTimeLimit) })
}

type DeployResponse = Awaited<ReturnType<MetadataApiDeploy['pollStatus']>>['response']

/**
 * Deploy a metadata-format folder and wait for the result. Warnings, such as one for deleting a component
 * the org never had, are logged and do not fail the deployment.
 */
export async function deployPackage(org: Org, mdapiPath: string, logger: Logger, options: MetadataApiDeployOptions['apiOptions'] = {}): Promise<DeployResponse> {
  const { MetadataApiDeploy } = await import('@salesforce/source-deploy-retrieve')
  const deploy = new MetadataApiDeploy({
    usernameOrConnection: org.connection, mdapiPath,
    // The library puts the package in a folder of the zip, which Salesforce reads only when singlePackage is off.
    apiOptions: { ignoreWarnings: true, ...options, singlePackage: false },
  })
  const job = await beginJob(org, 'deploy')
  const { id } = await deploy.start()
  await job?.accepted(id)
  const operation = options.checkOnly ? 'Validation' : 'Deployment'
  const settings = [options.rest ? 'REST' : 'SOAP', options.testLevel].filter(Boolean)
  logger.info(`${operation} ${id} started (${settings.join(', ')}).`)
  if (options.runTests?.length) logger.debug(`Specified tests: ${options.runTests.join(', ')}.`)
  let progress = ''
  deploy.onUpdate(update => {
    const current = deployProgress(update)
    if (current !== progress && !update.done) {
      const { numberTestsTotal, numberTestsCompleted, numberComponentsTotal, numberComponentsDeployed } = update
      const fraction = numberTestsTotal && (numberTestsCompleted > 0 || numberComponentsDeployed === numberComponentsTotal) ? numberTestsCompleted / numberTestsTotal
        : numberComponentsTotal ? numberComponentsDeployed / numberComponentsTotal : undefined
      logger.info(current, { deployProgress: fraction })
    }
    progress = current
  })
  const { response } = await finished(deploy)
  await job?.finish(response.success)
  const count = response.numberComponentsDeployed
  const summary = response.success && Number.isFinite(count) ? `${count} component${count === 1 ? '' : 's'}` : undefined
  logger.info(deployProgress(response, operation), { summary })
  if (!response.success) throw deployFailures(response)
  const { componentFailures = [], componentSuccesses = [] } = response.details ?? {}
  if (!options.checkOnly && !response.checkOnly) logChanges([componentSuccesses].flat(), logger)
  for (const problem of problemsOf([componentFailures, componentSuccesses].flat())) logger.warn(problem)
  return response
}

function deployProgress(result: DeployResponse, operation?: string): string {
  const { status, stateDetail, numberComponentsDeployed: done, numberComponentsTotal: total,
    numberTestsCompleted: tested, numberTestsTotal: tests, numberComponentErrors, numberTestErrors } = result
  const state = (status || 'Unknown').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  const parts = [operation ? `${operation} ${state}` : state.charAt(0).toUpperCase() + state.slice(1)]
  function count(label: string, completed: number, expected?: number) {
    const size = expected || completed
    if (size > 0) parts.push(`${expected && completed != null ? completed + '/' : ''}${size} ${label}${size === 1 ? '' : 's'}`)
  }
  count('component', done, total)
  count('component error', numberComponentErrors)
  count('Apex test', tested, tests)
  count('test failure', numberTestErrors)
  if (!operation && stateDetail) parts.push(stateDetail)
  return parts.join(' · ')
}

/** The manifest can appear in the results without a component type. */
function logChanges(messages: DeployMessage[], logger: Logger) {
  const counts = new Map<string, number>()
  for (const { componentType, fullName, created, deleted, changed } of messages) {
    if (!componentType || !fullName) continue
    const action = created === true || created === 'true' ? 'Created' : deleted === true || deleted === 'true' ? 'Deleted'
      : changed === true || changed === 'true' ? 'Updated' : undefined
    if (!action) continue
    counts.set(action, (counts.get(action) ?? 0) + 1)
    logger.debug(`${action} ${componentType} ${fullName}.`)
  }
  if (counts.size) {
    const summary = [...counts].map(([action, count]) => `${count} ${action.toLowerCase()}`).join(' · ')
    logger.info(summary, { summary, appendSummary: true })
  }
}

const problemsOf = (messages: DeployMessage[]): string[] => messages.filter(({ problem }) => problem)
  .map(({ componentType, fullName, fileName, lineNumber, columnNumber, problem }) => {
    const name = [componentType, fullName || fileName].filter(Boolean).join(' ')
    const location = [name, lineNumber, columnNumber].filter(Boolean).join(':')
    return location ? `${location}: ${problem}` : problem!
  })

function deployFailures({ details, errorMessage, status }: DeployResponse): NimbaError {
  const failures = [details?.componentFailures ?? []].flat()
  const apex = [details?.runTestResult?.failures ?? []].flat()
  const tests = apex.map(({ name, methodName, message, stackTrace }) =>
    [`${[name, methodName].filter(Boolean).join('.') || 'Apex test'}: ${message}`, stackTrace].filter(Boolean).join('\n'))
  const message = [...problemsOf(failures), ...tests].join('\n') || errorMessage || `The deployment ended as ${status}.`
  const diagnostic = [
    ...failures.map(item => componentFailure(item.fullName, item.fileName, Number(item.lineNumber), item.problem)),
    ...apex.map(item => testFailure(item.name, item.methodName)),
  ]
  if (!diagnostic.length) diagnostic.push({ code: 'DEPLOY_FAILED' })
  return new NimbaError('DEPLOY_FAILED', message, { diagnostic })
}

/** A metadata-format folder, and Salesforce's reason for each component it left out. */
type Retrieved = { folder: string; missing: string[] }

/** YAML reads 67.0 without quotes as the number 67, and Salesforce wants the text 67.0. */
export type ApiVersion = string | number
export const versionText = (version: ApiVersion) => Number(version).toFixed(1)
/** The version to use with an org, which is its connection's own unless a task names another. */
export const versionFor = (org: Org, version?: ApiVersion) => versionText(version ?? org.connection.getApiVersion())

/** Retrieve everything in a package of the org. */
export const retrievePackage = (org: Org, name: string, output: string, version?: ApiVersion) =>
  retrieve(org, output, { apiVersion: Number(versionFor(org, version)), packageNames: [name] })

/** Retrieve components. A type may name `*`, and needs no support in the deploy library. */
export const retrieveMembers = (org: Org, members: Members, output: string, version?: ApiVersion) => retrieve(org, output, {
  apiVersion: Number(versionFor(org, version)),
  unpackaged: { objectPermissions: [], types: Object.entries(members).map(([name, names]) => ({ name, members: names })), version: versionFor(org, version) },
})

type RetrieveRequest = Parameters<Org['connection']['metadata']['retrieve']>[0]

async function retrieve(org: Org, output: string, request: RetrieveRequest): Promise<Retrieved> {
  const { MetadataApiRetrieve } = await import('@salesforce/source-deploy-retrieve')
  const job = await beginJob(org, 'retrieve')
  const { id } = await org.connection.metadata.retrieve({ ...request, singlePackage: true })
  await job?.accepted(id)
  const retrieve = new MetadataApiRetrieve({ usernameOrConnection: org.connection, id, output, format: 'metadata', unzip: true })
  const { response } = await finished(retrieve)
  await job?.finish(response.success)
  return { folder: join(output, 'unpackaged'), missing: notRetrieved(response) }
}

/** The API names of every metadata type the org has, those of the parts of a file included. */
export async function metadataTypes(org: Org, version?: ApiVersion): Promise<string[]> {
  const { metadataObjects } = await org.connection.metadata.describe(versionFor(org, version))
  return [...new Set(metadataObjects.flatMap(({ xmlName, childXmlNames }) => [xmlName, ...[childXmlNames ?? []].flat()]))].filter(Boolean).sort()
}

export type ListedComponent = { type: string; name: string; lastModifiedByName: string; lastModifiedDate: string }

/** The components of these types in the org. A type that keeps its components in folders needs the folder. */
export async function listComponents(org: Org, queries: { type: string; folder?: string }[], version?: ApiVersion): Promise<ListedComponent[]> {
  const found = new Map<string, ListedComponent>()
  // Salesforce answers up to three at a time.
  for (let start = 0; start < queries.length; start += 3) {
    const answer = await org.connection.metadata.list(queries.slice(start, start + 3), versionFor(org, version))
    for (const { type, fullName: name, lastModifiedByName, lastModifiedDate } of [answer ?? []].flat()) {
      found.set(`${type}: ${name}`, { type, name, lastModifiedByName, lastModifiedDate })
    }
  }
  return [...found.values()]
}

/** What a retrieve that worked still left out. Salesforce reports a component it cannot find only as a message. */
export function notRetrieved(response: RetrieveResult['response']): string[] {
  const problems = [response.messages ?? []].flat().map(({ problem }) => problem)
  if (response.success) return problems
  const reason = 'errorMessage' in response ? String(response.errorMessage) : `The retrieve ended as ${response.status}.`
  throw new NimbaError('RETRIEVE_FAILED', problems.join('\n') || reason)
}
