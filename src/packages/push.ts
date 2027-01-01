import { setTimeout as pause } from 'node:timers/promises'
import type { Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { repeat } from '../network.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { quote, quoteAll } from '../salesforce/soql.js'
import { compareVersions, parseVersion, type Version } from './versions.js'

/** A version of a package that this org publishes. */
export type PublishedVersion = Version & { id: string }
export type PushError = { ErrorType: string | null; ErrorTitle: string | null; ErrorMessage: string | null; ErrorDetails: string | null; ErrorSeverity: string | null }
export type PushJob = { SubscriberOrganizationKey: string; Status: string; PackagePushErrors: { records: PushError[] } | null }
type VersionRow = { Id: string; ReleaseState: string; MajorVersion: number; MinorVersion: number; PatchVersion: number; BuildNumber: number }

/** Query an object that only an org that publishes a package has. */
const query = <Row extends object>(org: Org, soql: string): Promise<Row[]> => org.query<Row>(soql).catch((error: unknown) => {
  if (!(error instanceof Error && 'errorCode' in error && error.errorCode === 'INVALID_TYPE')) throw error
  throw new NimbaError('NOT_A_PUBLISHER', `This org cannot push upgrades. Run the task on the org that publishes the package, with a user who may push. ${error.message}`, { cause: error })
})

/** Every version of the package with this ID or namespace. The ID comes first. */
export async function publishedVersions(org: Org, packageId: string | null | undefined, namespace: string | null | undefined): Promise<PublishedVersion[]> {
  if (!packageId && !namespace) throw new NimbaError('NAMESPACE_REQUIRED', 'Set the namespace of the package, or its metadata_package_id.')
  const [found] = await query<{ Id: string }>(org, `SELECT Id FROM MetadataPackage WHERE ${packageId ? `Id = ${quote(packageId)}` : `NamespacePrefix = ${quote(namespace!)}`}`)
  if (!found) throw new NimbaError('PACKAGE_NOT_FOUND', `The org has no package with the ${packageId ? `ID ${packageId}` : `namespace ${namespace}`}.`)
  const rows = await org.query<VersionRow>('SELECT Id, ReleaseState, MajorVersion, MinorVersion, PatchVersion, BuildNumber '
    + `FROM MetadataPackageVersion WHERE MetadataPackageId = ${quote(found.Id)}`)
  return rows.map(row => ({ id: row.Id, major: row.MajorVersion, minor: row.MinorVersion, patch: row.PatchVersion, build: row.BuildNumber, beta: row.ReleaseState === 'Beta' }))
}

/** The version with this number. Without a build number, it is the newest build. */
export function versionNumbered(versions: readonly PublishedVersion[], text: string): PublishedVersion {
  const wanted = parseVersion(text)
  const [found] = versions.filter(version => version.beta === wanted.beta && version.major === wanted.major && version.minor === wanted.minor
    && version.patch === wanted.patch && (wanted.build === undefined || version.build === wanted.build)).sort((a, b) => compareVersions(b, a))
  if (!found) throw new NimbaError('VERSION_NOT_FOUND', `The package has no version ${text}.`)
  return found
}

/**
 * The orgs that have the package and can get `target`. Without `oldest`, these are the orgs on any other version that
 * is not newer. With it, they are the orgs on a release from `oldest` up to the target.
 */
export async function orgsToUpgrade(org: Org, versions: readonly PublishedVersion[], target: PublishedVersion, { oldest, where }: { oldest?: PublishedVersion; where?: string }): Promise<string[]> {
  const released = versions.filter(version => !version.beta)
  const active = `OrgStatus != 'Inactive' AND InstalledStatus = 'i'${where ? ` AND (${where})` : ''}`
  const subscribers = async (condition: string) =>
    (await org.query<{ OrgKey: string }>(`SELECT OrgKey FROM PackageSubscriber WHERE ${active} AND ${condition}`)).map(({ OrgKey }) => OrgKey)
  if (!oldest) {
    const excluded = [target, ...released.filter(version => compareVersions(version, target) > 0)]
    return subscribers(`MetadataPackageVersionId NOT IN (${quoteAll(excluded.map(({ id }) => id))})`)
  }
  const included = released.filter(version => compareVersions(version, target) < 0 && compareVersions(version, oldest) >= 0)
  if (!included.length) throw new NimbaError('VERSION_NOT_FOUND', 'No release is at or after min_version and before the version to push.')
  const orgs: string[] = []
  // One query for several versions of a popular package can time out.
  for (const { id } of included) orgs.push(...await subscribers(`MetadataPackageVersionId = ${quote(id)}`))
  return orgs
}

/** Salesforce accepts no more than this many in one request. */
export const largestBatch = 200

/** Schedule an upgrade of these orgs. Returns the push request, or undefined when Salesforce accepted none of the orgs. */
export async function schedulePush(org: Org, { versionId, orgs, start, batchSize }: { versionId: string; orgs: readonly string[]; start: Date; batchSize: number }, logger: Logger, signal?: AbortSignal): Promise<string | undefined> {
  const requests = org.connection.sobject('PackagePushRequest')
  const created = await requests.create({ PackageVersionId: versionId, ScheduledStartTime: start.toISOString() })
  if (!created.success) throw new NimbaError('PUSH_FAILED', created.errors.map(error => error.message).join(' '))
  const { id } = created
  logger.info(`Created push request ${id}.`)
  let accepted = 0
  try {
    for (let at = 0; at < orgs.length; at += batchSize) accepted += await addOrgs(org, id, orgs.slice(at, at + batchSize), logger)
    logger.info(`Push request ${id} holds ${accepted} of ${orgs.length} org(s).`)
    // Salesforce needs a moment to prepare the jobs of a large request.
    if (accepted > 1000) await pause(30_000, undefined, { signal })
  } catch (error) {
    throw new NimbaError('PUSH_NOT_STARTED', `${reason(error)} Push request ${id} ${await cancel(org, id)}, so no org is upgraded.`, { cause: error })
  }
  if (!accepted) {
    logger.warn(`Salesforce accepted no org. Push request ${id} ${await cancel(org, id)}.`)
    return undefined
  }
  try {
    const started = await requests.update({ Id: id, Status: 'Pending' })
    if (!started.success) throw new Error(started.errors.map(error => error.message).join(' '))
  } catch (error) {
    throw new NimbaError('PUSH_UNKNOWN', `Push request ${id} may be scheduled for ${start.toISOString()}. Look at its status before you do anything else. ${reason(error)}`, { cause: error })
  }
  return id
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Cancel a request that was never started. Salesforce runs none until its status is Pending, so a failure here is safe. */
async function cancel(org: Org, id: string): Promise<string> {
  const result = await org.connection.sobject('PackagePushRequest').update({ Id: id, Status: 'Canceled' }).catch(() => undefined)
  return result?.success ? 'is canceled' : 'was never started'
}

type Rejection = { referenceId: string; errors: { statusCode: string; message: string }[] }
const skipped = ['DUPLICATE_VALUE', 'INVALID_OPERATION', 'UNKNOWN_EXCEPTION']

/** Add orgs to a request, without those that Salesforce refuses. It adds all orgs of a batch or none. */
async function addOrgs(org: Org, request: string, orgs: readonly string[], logger: Logger): Promise<number> {
  for (let batch = [...orgs]; batch.length;) {
    const records = batch.map(key => ({ attributes: { type: 'PackagePushJob', referenceId: key }, PackagePushRequestId: request, SubscriberOrganizationKey: key }))
    const refused = await repeat(() => send(org, records), error => error instanceof Momentary)
    if (!refused.length) return batch.length
    for (const { referenceId, errors } of refused) logger.info(`Skipping org ${referenceId}: ${errors.map(({ message }) => message).join(' ')}`)
    const left = batch.filter(key => !refused.some(({ referenceId }) => referenceId === key))
    if (left.length === batch.length) throw new NimbaError('PUSH_FAILED', 'Salesforce refused orgs that are not in the request.')
    batch = left
  }
  return 0
}

/** Salesforce refused a batch for a reason that passes. */
class Momentary extends Error {}

/** Returns the orgs that Salesforce refused, in which case it added none. */
async function send(org: Org, records: object[]): Promise<Rejection[]> {
  try {
    const url = `/services/data/v${org.connection.version}/composite/tree/PackagePushJob`
    await org.connection.request({ method: 'POST', url, body: JSON.stringify({ records }), headers: { 'content-type': 'application/json' } })
    return []
  } catch (error) {
    const refused = rejections(error)
    const errors = refused.flatMap(({ errors }) => errors)
    if (errors.some(({ message }) => message.includes('Something bad has happened'))) throw new Momentary(errors[0]!.message)
    if (!errors.length || errors.some(({ statusCode }) => !skipped.includes(statusCode))) throw errors.length ? new NimbaError('PUSH_FAILED', errors.map(({ message }) => message).join(' ')) : error
    return refused
  }
}

/** jsforce puts an answer it cannot read, such as this list of refused records, in the message of its error. */
function rejections(error: unknown): Rejection[] {
  try {
    return (JSON.parse((error as Error).message) as { results?: Rejection[] }).results ?? []
  } catch {
    return []
  }
}

/** Wait for a push request to end. Returns its last status. */
export function pushEnd(org: Org, id: string, signal?: AbortSignal): Promise<string> {
  return poll(async () => {
    const [request] = await org.query<{ Status: string }>(`SELECT Status FROM PackagePushRequest WHERE Id = ${quote(id)}`)
    if (!request) throw new NimbaError('PUSH_NOT_FOUND', `The org has no push request ${id}.`)
    return ['Succeeded', 'Failed', 'Canceled'].includes(request.Status) ? request.Status : undefined
  }, signal)
}

/** The jobs of a push request that did not succeed, one for each org. */
export const unsuccessfulJobs = (org: Org, id: string) => query<PushJob>(org,
  'SELECT SubscriberOrganizationKey, Status, (SELECT ErrorDetails, ErrorMessage, ErrorSeverity, ErrorTitle, ErrorType FROM PackagePushErrors) '
  + `FROM PackagePushJob WHERE PackagePushRequestId = ${quote(id)} AND Status != 'Succeeded'`)
