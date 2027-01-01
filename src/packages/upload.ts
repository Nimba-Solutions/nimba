import type { Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { beginJob } from '../salesforce/jobs.js'
import { uploadRequest } from '../salesforce/jobs-status.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { quote } from '../salesforce/soql.js'

export type Upload = {
  name: string
  namespace: string
  production?: boolean
  major_version?: number
  minor_version?: number
  description?: string
  password?: string
  post_install_url?: string
  release_notes_url?: string
}
export type UploadedVersion = { version_number: string; version_id: string; package_id: string }
type VersionRow = { MajorVersion: number; MinorVersion: number; PatchVersion: number; BuildNumber: number; ReleaseState: string }

const versionFields = 'MajorVersion, MinorVersion, PatchVersion, BuildNumber, ReleaseState'

/** Upload the first-generation package of a packaging org as a new version. */
export async function uploadPackage(org: Org, upload: Upload, logger: Logger, signal?: AbortSignal): Promise<UploadedVersion> {
  const [found] = await org.query<{ Id: string }>(`SELECT Id FROM MetadataPackage WHERE NamespacePrefix = ${quote(upload.namespace)}`, { tooling: true })
  if (!found) throw new NimbaError('PACKAGE_NOT_FOUND', `The org has no package with the namespace ${upload.namespace}.`)
  const [latest] = await org.query<VersionRow>(`SELECT ${versionFields} FROM MetadataPackageVersion WHERE MetadataPackageId = ${quote(found.Id)}`
    + ' ORDER BY MajorVersion DESC, MinorVersion DESC, PatchVersion DESC, ReleaseState DESC LIMIT 1', { tooling: true })
  const { major, minor } = nextVersion(latest, upload)
  const started = new Date()
  const job = await beginJob(org, 'upload')
  const result = await org.connection.tooling.sobject('PackageUploadRequest').create({
    MetadataPackageId: found.Id, VersionName: upload.name, IsReleaseVersion: upload.production ?? false, MajorVersion: major, MinorVersion: minor,
    ...upload.description && { Description: upload.description },
    ...upload.password && { Password: upload.password },
    ...upload.post_install_url && { PostInstallUrl: upload.post_install_url },
    ...upload.release_notes_url && { ReleaseNotesUrl: upload.release_notes_url },
  })
  if (!result.success) {
    await job?.finish(false)
    throw new NimbaError('PACKAGE_UPLOAD_FAILED', result.errors.map(error => error.message).join(' '))
  }
  await job?.accepted(result.id)
  logger.info(`Uploading version ${major}.${minor}, in request ${result.id}.`)
  const versionId = await finished(org, result.id, started, signal, job)
  await job?.finish(true, versionId)
  logger.info(`The upload is done. The version ID is ${versionId}.`)
  return { version_number: await numberOf(org, versionId), version_id: versionId, package_id: found.Id }
}

/** The version to upload. A beta keeps its number until it is released, and Salesforce accepts no number below the latest. */
function nextVersion(latest: VersionRow | undefined, { major_version, minor_version }: Upload): { major: number; minor: number } {
  if (!latest) return { major: major_version ?? 1, minor: minor_version ?? 0 }
  const { MajorVersion, MinorVersion } = latest
  const beta = latest.ReleaseState === 'Beta'
  const major = major_version ?? MajorVersion
  if (major > MajorVersion) return { major, minor: minor_version ?? 0 }
  const next = beta ? MinorVersion : MinorVersion + 1
  const minor = minor_version ?? next
  if (major === MajorVersion && (beta ? minor === next : minor >= next)) return { major, minor }
  throw new NimbaError('INVALID_VERSION', `The latest version is ${MajorVersion}.${MinorVersion}${beta ? ', a beta' : ''}, so ${major}.${minor} cannot come next. `
    + `Use ${MajorVersion}.${next}${beta ? '' : ' or later'}, or a higher major version.`)
}

/** Wait for the upload. Returns the ID of the version. */
async function finished(org: Org, requestId: string, started: Date, signal: AbortSignal | undefined, job: Awaited<ReturnType<typeof beginJob>>): Promise<string> {
  return poll(async () => {
    const request = await uploadRequest(org, requestId)
    if (request?.Status === 'SUCCESS' && request.MetadataPackageVersionId) return request.MetadataPackageVersionId
    if (request && ['QUEUED', 'IN_PROGRESS'].includes(request.Status)) return undefined
    if (request && request.Status !== 'SUCCESS') await job?.finish(false)
    const errors = request?.Errors?.errors.map(({ message }) => message) ?? []
    const failures = errors.includes('ApexTestFailure') ? await failedTests(org, started) : []
    throw new NimbaError('PACKAGE_UPLOAD_FAILED', [`Upload request ${requestId} ended as ${request?.Status ?? 'missing'}.`, ...errors, ...failures].join('\n'))
  }, signal)
}

async function failedTests(org: Org, started: Date): Promise<string[]> {
  const rows = await org.query<{ ApexClass: { Name: string }; MethodName: string; Message: string | null }>(
    `SELECT ApexClass.Name, MethodName, Message FROM ApexTestResult WHERE Outcome = 'Fail' AND TestTimestamp >= ${started.toISOString()}`, { tooling: true })
  return rows.map(({ ApexClass, MethodName, Message }) => `${ApexClass.Name}.${MethodName}: ${Message}`)
}

/** `1.2`, `1.2.1` or `1.2 (Beta 3)`. */
async function numberOf(org: Org, versionId: string): Promise<string> {
  const [version] = await org.query<VersionRow>(`SELECT ${versionFields} FROM MetadataPackageVersion WHERE Id = ${quote(versionId)}`, { tooling: true })
  if (!version) throw new NimbaError('VERSION_NOT_FOUND', `The package version ${versionId} was uploaded, but the org does not show its number.`)
  const { MajorVersion, MinorVersion, PatchVersion, BuildNumber, ReleaseState } = version
  return `${MajorVersion}.${MinorVersion}${PatchVersion ? `.${PatchVersion}` : ''}${ReleaseState === 'Beta' ? ` (Beta ${BuildNumber})` : ''}`
}
