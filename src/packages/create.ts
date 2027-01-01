import { createHash } from 'node:crypto'
import type { Logger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { NimbaError } from '../errors.js'
import { beginJob } from '../salesforce/jobs.js'
import { packageRequest } from '../salesforce/jobs-status.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { quote } from '../salesforce/soql.js'
import type { BuildOrg } from './build-org.js'
import { parseVersion, type Version } from './versions.js'

export type VersionPart = 'major' | 'minor' | 'patch' | 'build'
export type NewVersion = {
  package_name: string
  package_type: 'Unlocked' | 'Managed'
  namespace?: string | null
  version_name?: string
  version_base?: string
  version_type?: VersionPart
  skip_validation?: boolean
  org_dependent?: boolean
  post_install_script?: string | null
  uninstall_script?: string | null
  install_key?: string
  force_upload?: boolean
  ancestor_id?: string
  /** IDs, which start with 04t, of the package versions this one needs. */
  dependencies: string[]
  build_org?: BuildOrg
}
export type CreatedVersion = { package_id: string; request_id: string; package2_version_id: string; subscriber_package_version_id: string; version_number: string }
type PackageVersionRow = { Id: string; Package2Id: string; SubscriberPackageVersionId: string; MajorVersion: number; MinorVersion: number; PatchVersion: number; BuildNumber: number; IsReleased: boolean }

const versionFields = 'Id, Package2Id, SubscriberPackageVersionId, MajorVersion, MinorVersion, PatchVersion, BuildNumber, IsReleased'
const numberOf = (row: PackageVersionRow) => [row.MajorVersion, row.MinorVersion, row.PatchVersion, row.BuildNumber].join('.')

function buildAttempt(version: NewVersion) {
  const { GITHUB_ACTIONS, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_REPOSITORY_ID, GITHUB_SHA, NIMBA_PACKAGE_HUB_ID } = process.env
  if (!version.force_upload || GITHUB_ACTIONS !== 'true' || !NIMBA_PACKAGE_HUB_ID) return
  if (!GITHUB_RUN_ID || !GITHUB_REPOSITORY_ID || !GITHUB_SHA || !/^[1-9]\d*$/.test(GITHUB_RUN_ATTEMPT ?? ''))
    throw new NimbaError('PACKAGE_RUN_MISSING', 'The package build needs a GitHub repository, commit, run ID and attempt number.')
  return { identity: [GITHUB_REPOSITORY_ID, GITHUB_RUN_ID, GITHUB_SHA], retry: GITHUB_RUN_ATTEMPT !== '1' }
}

const uncertain = () => new NimbaError('PACKAGE_RUN_UNCONFIRMED',
  'Cannot identify one matching package request for this workflow run. Check the Dev Hub before starting a new build.')

/** Build a package version from metadata-format files, by path. `hub` is the Dev Hub. A build of the same files is used again. */
export async function createVersion(hub: Org, files: ReadonlyMap<string, Uint8Array>, version: NewVersion, logger: Logger, signal?: AbortSignal): Promise<CreatedVersion> {
  const attempt = buildAttempt(version)
  const packageId = await findOrCreatePackage(hub, version, logger, attempt?.retry)
  const { descriptor: shape, settings } = version.build_org ?? {}
  const descriptor = {
    ...shape,
    id: packageId, path: '', versionName: version.version_name ?? 'Release', versionNumber: await nextNumber(hub, packageId, version),
    ancestorId: version.ancestor_id ? (await packageVersion(hub, version.ancestor_id)).Id : '',
    ...version.post_install_script && { postInstallScript: version.post_install_script },
    ...version.uninstall_script && { uninstallScript: version.uninstall_script },
    ...version.dependencies.length && { dependencies: version.dependencies.map(id => ({ subscriberPackageVersionId: id })) },
  }
  const digest = fingerprint(new Map([...files, ...[...settings ?? []].map(([path, bytes]) => [`settings/${path}`, bytes] as const), ...shape ? [['shape', Buffer.from(JSON.stringify(shape))] as const] : []]))
  // A rerun has a new machine and journal. Only the Dev Hub can attest to the earlier submission.
  const tag = attempt ? 'run:' + createHash('sha256').update(JSON.stringify([
    attempt.identity, digest, version.dependencies, version.ancestor_id, version.version_type, version.version_base,
    version.version_name, version.post_install_script, version.uninstall_script,
  ])).digest('hex').slice(0, 32) : 'hash:' + digest
  const skipValidation = version.skip_validation ?? false
  const existing = version.force_upload && !attempt ? [] : await hub.query<{ Id: string }>(
    `SELECT Id FROM Package2VersionCreateRequest WHERE Package2Id = ${quote(packageId)} AND Status != 'Error' AND SkipValidation = ${skipValidation}`
    + ` AND Tag = ${quote(tag)} ORDER BY CreatedDate DESC`, { tooling: true })
  if (attempt && (existing.length > 1 || ((attempt.retry || existing.length === 1) && !existing[0]?.Id))) throw uncertain()
  if (existing[0]) logger.info('A version with the same files exists, or is being built. Using it.')
  const job = await beginJob(hub, 'package')
  const requestId = existing[0]?.Id ?? await create(hub, 'Package2VersionCreateRequest', {
    Package2Id: packageId, SkipValidation: skipValidation, CalculateCodeCoverage: !skipValidation, Tag: tag,
    VersionInfo: (await zip(new Map([['package.zip', await zip(files)], ['package2-descriptor.json', Buffer.from(JSON.stringify(descriptor))], ...settings ? [['settings.zip', await zip(settings)] as const] : []]))).toString('base64'),
    ...version.install_key && { InstallKey: version.install_key },
  })
  await job?.accepted(requestId)
  logger.info(`Waiting for package version request ${requestId}.`)
  const built = await finished(hub, requestId, signal, job)
  await job?.finish(true, built)
  const [row] = await hub.query<PackageVersionRow>(`SELECT ${versionFields} FROM Package2Version WHERE Id = ${quote(built)}`, { tooling: true })
  if (!row) throw new NimbaError('VERSION_NOT_FOUND', `Request ${requestId} succeeded, but the Dev Hub does not show its version ${built}.`)
  return { package_id: packageId, request_id: requestId, package2_version_id: built, subscriber_package_version_id: row.SubscriberPackageVersionId, version_number: numberOf(row) }
}

/** The IDs of the package versions that a version needs, in the order to install them. */
export async function dependenciesOf(org: Org, versionId: string, installKey?: string): Promise<string[]> {
  const [version] = await org.query<{ Dependencies: { ids: { subscriberPackageVersionId: string }[] } | null }>(
    `SELECT Dependencies FROM SubscriberPackageVersion WHERE Id = ${quote(versionId)}${installKey ? ` AND InstallationKey = ${quote(installKey)}` : ''}`, { tooling: true })
  if (!version) throw new NimbaError('VERSION_NOT_FOUND', `The org cannot read the dependencies of ${versionId}. If it has an installation key, set install_key.`)
  return (version.Dependencies?.ids ?? []).map(({ subscriberPackageVersionId: id }) => id)
}

/** The namespaces of the packages that these versions belong to. */
export async function namespacesOf(org: Org, versionIds: readonly string[]): Promise<Set<string>> {
  const namespaces = new Set<string>()
  // Salesforce answers a query for a subscriber package only when it names one ID.
  for (const id of versionIds) {
    const [version] = await org.query<{ SubscriberPackageId: string }>(`SELECT SubscriberPackageId FROM SubscriberPackageVersion WHERE Id = ${quote(id)}`, { tooling: true })
    const [found] = version ? await org.query<{ NamespacePrefix: string | null }>(`SELECT NamespacePrefix FROM SubscriberPackage WHERE Id = ${quote(version.SubscriberPackageId)}`, { tooling: true }) : []
    if (found?.NamespacePrefix) namespaces.add(found.NamespacePrefix)
  }
  return namespaces
}

/** Release a version, so production orgs can install it. Returns its number, and the IDs of the versions it needs. */
export async function promoteVersion(hub: Org, versionId: string, { expected_package_id, promote_dependencies, install_key, logger }:
  { expected_package_id?: string; promote_dependencies?: boolean; install_key?: string; logger: Logger }): Promise<{ version_number: string; dependencies: string[] }> {
  const target = await packageVersion(hub, versionId)
  if (expected_package_id && target.Package2Id !== expected_package_id) {
    throw new NimbaError('PACKAGE_MISMATCH', `The Dev Hub did not confirm that ${versionId} belongs to package ${expected_package_id}.`)
  }
  const dependencies = await dependenciesOf(hub, versionId, install_key)
  const needed: PackageVersionRow[] = []
  for (const id of dependencies) {
    const [found] = await versionsWith(hub, id)
    if (!found) logger.warn(`${id} is not a second-generation package of this Dev Hub, so Nimba cannot tell whether it is released.`)
    else if (!found.IsReleased) needed.push(found)
  }
  if (needed.length && !promote_dependencies) {
    throw new NimbaError('DEPENDENCY_NOT_RELEASED',
      `Promote these first, or set promote_dependencies: ${needed.map(row => row.SubscriberPackageVersionId).join(', ')}.`)
  }
  for (const row of [...needed, target].filter(row => !row.IsReleased)) {
    const result = await hub.connection.tooling.sobject('Package2Version').update({ Id: row.Id, IsReleased: true })
    if (!result.success) throw new NimbaError('PROMOTE_FAILED', result.errors.map(error => error.message).join(' '))
    logger.info(`Promoted ${row.SubscriberPackageVersionId} (${numberOf(row)}).`)
  }
  return { version_number: numberOf(target), dependencies }
}

const versionsWith = (hub: Org, versionId: string) => hub.query<PackageVersionRow>(
  `SELECT ${versionFields} FROM Package2Version WHERE SubscriberPackageVersionId = ${quote(versionId)}`, { tooling: true })

async function packageVersion(hub: Org, versionId: string): Promise<PackageVersionRow> {
  const [row] = await versionsWith(hub, versionId)
  if (!row) throw new NimbaError('VERSION_NOT_FOUND', `This Dev Hub has no package version ${versionId}.`)
  return row
}

async function findOrCreatePackage(hub: Org, { package_name: name, package_type: type, namespace, org_dependent = false }: NewVersion, logger: Logger, retry = false): Promise<string> {
  const found = await hub.query<{ Id: string }>(
    `SELECT Id FROM Package2 WHERE IsDeprecated = FALSE AND ContainerOptions = ${quote(type)} AND IsOrgDependent = ${org_dependent}`
    + ` AND Name = ${quote(name)} AND NamespacePrefix = ${namespace ? quote(namespace) : 'null'}`, { tooling: true })
  if (found.length > 1) throw new NimbaError('PACKAGE_AMBIGUOUS', `The Dev Hub has ${found.length} ${type} packages named ${name}.`)
  if (found[0]) return found[0].Id
  if (retry) throw uncertain()
  logger.info(`Creating the ${type} package ${name}.`)
  return create(hub, 'Package2', { ContainerOptions: type, IsOrgDependent: org_dependent, Name: name, ...namespace && { NamespacePrefix: namespace } })
}

async function nextNumber(hub: Org, packageId: string, { version_base, version_type = 'build' }: NewVersion): Promise<string> {
  const [latest] = version_base ? [] : await hub.query<PackageVersionRow>(
    `SELECT ${versionFields} FROM Package2Version WHERE Package2Id = ${quote(packageId)}`
    + ' ORDER BY MajorVersion DESC, MinorVersion DESC, PatchVersion DESC, BuildNumber DESC LIMIT 1', { tooling: true })
  const { major, minor, patch }: Pick<Version, 'major' | 'minor' | 'patch'> = version_base ? parseVersion(version_base)
    : { major: latest?.MajorVersion ?? 0, minor: latest?.MinorVersion ?? 0, patch: latest?.PatchVersion ?? 0 }
  const next = { major: [major + 1, 0, 0], minor: [major, minor + 1, 0], patch: [major, minor, patch + 1], build: [major, minor, patch] }
  return [...next[version_type], 'NEXT'].join('.')
}

async function finished(hub: Org, requestId: string, signal: AbortSignal | undefined, job: Awaited<ReturnType<typeof beginJob>>): Promise<string> {
  return poll(async () => {
    const request = await packageRequest(hub, requestId)
    if (request?.Status === 'Success' && request.Package2VersionId) return request.Package2VersionId
    if (request && request.Status !== 'Error') return undefined
    if (request) await job?.finish(false)
    const errors = await hub.query<{ Message: string }>(
      `SELECT Message FROM Package2VersionCreateRequestError WHERE ParentRequest.Id = ${quote(requestId)}`, { tooling: true })
    throw new NimbaError('PACKAGE_BUILD_FAILED', errors.map(error => error.Message).join('\n') || `Request ${requestId} failed without a reason.`)
  }, signal)
}

async function create(hub: Org, object: string, fields: Record<string, unknown>): Promise<string> {
  const result = await hub.connection.tooling.sobject(object).create(fields)
  if (!result.success) throw new NimbaError('PACKAGE_BUILD_FAILED', result.errors.map(error => error.message).join(' '))
  return result.id
}

async function zip(files: ReadonlyMap<string, Uint8Array>): Promise<Buffer> {
  const archive = new JSZip()
  for (const [path, bytes] of files) archive.file(path, bytes)
  return archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

function fingerprint(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash('sha256')
  for (const path of [...files.keys()].sort()) hash.update(path).update('\0').update(createHash('sha256').update(files.get(path)!).digest())
  return hash.digest('hex').slice(0, 32)
}
