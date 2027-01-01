import type { Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { quote } from '../salesforce/soql.js'
import { installedPackages } from './versions.js'

/** Uninstall the package with a namespace through a request, which second-generation packages need. Returns false when the org does not have it. */
export async function requestUninstall(org: Org, namespace: string, logger: Logger, signal?: AbortSignal): Promise<boolean> {
  const installed = (await installedPackages(org)).find(found => found.namespace === namespace)
  if (!installed) return false
  const { tooling } = org.connection
  const created = await tooling.sobject('SubscriberPackageVersionUninstallRequest').create({ SubscriberPackageVersionId: installed.versionId })
  if (!created.success) throw failed(namespace, created.errors.map(error => error.message))
  logger.info(`Waiting for uninstall request ${created.id}.`)
  await poll(async () => {
    const [request] = await org.query<{ Status: string }>(`SELECT Status FROM SubscriberPackageVersionUninstallRequest WHERE Id = ${quote(created.id)}`, { tooling: true })
    if (request?.Status !== 'Error') return request?.Status === 'Success' || undefined
    const errors = await org.query<{ Message: string }>(
      `SELECT Message FROM SubscriberPackageVersionUninstallRequestError WHERE ParentRequest.Id = ${quote(created.id)}`, { tooling: true })
    throw failed(namespace, errors.map(error => error.Message))
  }, signal)
  return true
}

const failed = (namespace: string, reasons: string[]) =>
  new NimbaError('UNINSTALL_FAILED', `Salesforce did not uninstall ${namespace}. ${reasons.join(' ') || 'It gave no reason.'}`)
