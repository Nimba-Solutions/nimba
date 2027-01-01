import { NimbaError } from '../errors.js'
import type { Org } from './org.js'
import { quote } from './soql.js'

export const jobKinds = ['deploy', 'retrieve', 'package', 'upload', 'apex', 'install', 'bulk'] as const
type Outcome = { state: 'succeeded' | 'failed'; resultId?: string }
type Upload = { Status: string; MetadataPackageVersionId: string | null; Errors: { errors: { message: string }[] } | null }
export type QueueItem = { ApexClassId: string; Status: string; ExtendedStatus: string | null }

export async function packageRequest(hub: Org, id: string) {
  const [request] = await hub.query<{ Status: string; Package2VersionId: string | null }>(
    `SELECT Status, Package2VersionId FROM Package2VersionCreateRequest WHERE Id = ${quote(id)}`, { tooling: true })
  return request
}

export async function uploadRequest(org: Org, id: string) {
  const [request] = await org.query<Upload>(
    `SELECT Status, Errors, MetadataPackageVersionId FROM PackageUploadRequest WHERE Id = ${quote(id)}`, { tooling: true })
  return request
}

export async function apexQueue(org: Org, id: string) {
  const queue = await org.query<QueueItem>(
    `SELECT ApexClassId, Status, ExtendedStatus FROM ApexTestQueueItem WHERE ParentJobId = ${quote(id)}`, { tooling: true })
  if (!queue.length) throw new NimbaError('TESTS_NOT_QUEUED', 'Salesforce queued none of the test classes.')
  const done = queue.filter(({ Status }) => ['Completed', 'Failed', 'Aborted'].includes(Status)).length
  return { queue, done }
}

export async function jobStatus(org: Org, kind: typeof jobKinds[number], id: string, expectedRows?: number): Promise<Outcome | undefined> {
  if (kind === 'deploy' || kind === 'retrieve') {
    const result = kind === 'deploy' ? await org.connection.metadata.checkDeployStatus(id)
      : await org.connection.metadata.checkRetrieveStatus(id)
    if (result.done === false) return
    if (result.done === true && typeof result.success === 'boolean') return { state: result.success ? 'succeeded' : 'failed' }
  } else if (kind === 'install') {
    const [request] = await org.query<{ Status: string }>(
      `SELECT Status FROM PackageInstallRequest WHERE Id = ${quote(id)}`, { tooling: true })
    if (request?.Status === 'SUCCESS') return { state: 'succeeded' }
    if (request?.Status === 'ERROR') return { state: 'failed' }
    if (request?.Status) return
  } else if (kind === 'bulk') {
    const { connection } = org
    const job = await connection.request<{
      state: string; numberBatchesQueued: number; numberBatchesInProgress: number
      numberBatchesFailed: number; numberRecordsFailed: number; numberRecordsProcessed: number
    }>({
      method: 'GET', url: `${connection.instanceUrl}/services/async/${connection.version}/job/${encodeURIComponent(id)}`,
      headers: { 'content-type': 'application/json', 'X-SFDC-Session': connection.accessToken ?? '' },
    })
    if (job.state === 'Aborted' || job.state === 'Failed') return { state: 'failed' }
    if (job.state === 'Open' || job.numberBatchesQueued > 0 || job.numberBatchesInProgress > 0) return
    if (job.state === 'Closed' && job.numberBatchesQueued === 0 && job.numberBatchesInProgress === 0
      && Number.isInteger(job.numberBatchesFailed) && Number.isInteger(job.numberRecordsFailed)
      && Number.isInteger(job.numberRecordsProcessed) && expectedRows !== undefined) {
      return { state: job.numberBatchesFailed || job.numberRecordsFailed || job.numberRecordsProcessed !== expectedRows ? 'failed' : 'succeeded' }
    }
  } else if (kind === 'package') {
    const request = await packageRequest(org, id)
    if (request?.Status === 'Error') return { state: 'failed' }
    if (request?.Status === 'Success' && request.Package2VersionId) return { state: 'succeeded', resultId: request.Package2VersionId }
    if (request?.Status && request.Status !== 'Success') return
  } else if (kind === 'upload') {
    const request = await uploadRequest(org, id)
    if (request?.Status === 'SUCCESS' && request.MetadataPackageVersionId) return { state: 'succeeded', resultId: request.MetadataPackageVersionId }
    if (request && ['QUEUED', 'IN_PROGRESS'].includes(request.Status)) return
    if (request?.Status && request.Status !== 'SUCCESS') return { state: 'failed' }
  } else {
    const { queue, done } = await apexQueue(org, id)
    if (done < queue.length) return
    if (queue.some(item => item.Status !== 'Completed')) return { state: 'failed' }
    const rows = await org.query<{ Outcome: string }>(
      `SELECT Outcome FROM ApexTestResult WHERE AsyncApexJobId = ${quote(id)}`, { tooling: true })
    if (rows.length) return { state: rows.every(row => ['Pass', 'Skip'].includes(row.Outcome)) ? 'succeeded' : 'failed' }
  }
  throw new NimbaError('JOB_STATUS_MISSING', 'Salesforce did not return a complete job status.')
}
