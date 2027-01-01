import { setTimeout as pause } from 'node:timers/promises'
import type { Logger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { beginJob } from '../salesforce/jobs.js'
import { quote } from '../salesforce/soql.js'
import { checkAvailability, InstallFailure, refusal } from './install-status.js'
import { installedPackages, parseVersion, satisfies } from './versions.js'

export type PackageVersion = { versionId: string } | { namespace: string; version: string }
export type InstallSettings = {
  activate_remote_site_settings?: boolean
  name_conflict_resolution?: 'Block' | 'RenameMetadata'
  security_type?: 'FULL' | 'CUSTOM' | 'NONE' | 'PUSH'
  apex_compile_type?: 'all' | 'package'
  upgrade_type?: 'delete-only' | 'deprecate-only' | 'mixed'
  password?: string
}
export type Retries = { retries: number; retry_interval: number; retry_interval_add: number }
export const defaultRetries: Retries = { retries: 20, retry_interval: 5, retry_interval_add: 30 }

/** Install a package version unless the org already has it. Returns whether it installed anything. */
export async function installPackage(org: Org, wanted: PackageVersion, settings: InstallSettings = {},
  { logger, signal, label, ...retry }: Partial<Retries> & { logger: Logger; signal?: AbortSignal; label?: string }): Promise<boolean> {
  const name = label ?? ('versionId' in wanted ? wanted.versionId : `${wanted.namespace} ${wanted.version}`)
  if (await isInstalled(org, wanted)) {
    logger.info(`${name} is already installed.`)
    return false
  }
  const { retries, retry_interval, retry_interval_add } = { ...defaultRetries, ...retry }
  if (!Number.isSafeInteger(retries) || retries < 0 || [retry_interval, retry_interval_add].some(n => !Number.isFinite(n) || n < 0))
    throw new NimbaError('INVALID_OPTION', 'Use a nonnegative whole retry count and nonnegative wait times.')
  logger.info(`Installing ${name}.`)
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    if (attempt && await isInstalled(org, wanted)) return false
    try {
      await ('versionId' in wanted ? installById(org, wanted.versionId, settings, signal) : installByNumber(org, wanted, settings, signal))
      return true
    } catch (error) {
      if (!(error instanceof InstallFailure) || !error.temporary || attempt >= retries) throw error
      const seconds = Math.min(30, retry_interval + attempt * retry_interval_add)
      logger.warn(`${error.summary} Retrying ${name} in ${seconds} seconds (retry ${attempt + 1} of ${retries}).`)
      await pause(seconds * 1000, undefined, { signal })
    }
  }
}

async function isInstalled(org: Org, wanted: PackageVersion): Promise<boolean> {
  const installed = await installedPackages(org)
  if ('versionId' in wanted) return installed.some(({ versionId }) => versionId.slice(0, 15) === wanted.versionId.slice(0, 15))
  const version = parseVersion(wanted.version)
  return installed.some(found => found.namespace?.toLowerCase() === wanted.namespace.toLowerCase() && satisfies(found, version))
}

type InstallRequest = { Id: string; Status: string; Errors: { errors: { message: string }[] } | null }

async function installById(org: Org, versionId: string, settings: InstallSettings, signal?: AbortSignal) {
  if (settings.security_type === 'PUSH') throw new NimbaError('INVALID_OPTION', 'security_type PUSH does not work with a package version ID.')
  const requests = (where: string) => org.query<InstallRequest>(
    `SELECT Id, Status, Errors FROM PackageInstallRequest WHERE ${where}`, { tooling: true })
  // A request that an interrupted run left behind is still installing the package.
  const [running] = await requests(`SubscriberPackageVersionKey = ${quote(versionId)} AND Status = 'IN_PROGRESS'`)
  if (running?.Status === 'IN_PROGRESS' && !running.Id)
    throw new NimbaError('PACKAGE_INSTALL_FAILED', 'A package installation is in progress. Check Salesforce before retrying.')
  // An installation key must never appear in a query URL.
  if (!running?.Id && !settings.password) await checkAvailability(org, versionId)
  signal?.throwIfAborted()
  const job = await beginJob(org, 'install')
  const id = running?.Id ?? await requestInstall(org, versionId, settings).catch(async error => {
    const failure = error instanceof InstallFailure ? error : refusal(error, settings.password)
    if (!failure) throw error
    await job?.finish(false)
    throw failure
  })
  await job?.accepted(id)
  await poll(async () => {
    const [request] = await requests(`Id = ${quote(id)}`)
    if (request?.Status === 'SUCCESS') {
      await job?.finish(true)
      return true
    }
    // Salesforce can report UNKNOWN for a while. Only ERROR is final.
    if (request && request.Status !== 'ERROR') return undefined
    if (!request) throw new NimbaError('PACKAGE_INSTALL_FAILED', `Install request ${id} is missing. Check Salesforce before retrying.`)
    await job?.finish(false)
    const reasons = request.Errors?.errors?.map(error => error.message) ?? []
    throw new InstallFailure(reasons.length ? reasons : [`Install request ${id} ended as ERROR.`], settings.password)
  }, signal)
}

async function requestInstall(org: Org, versionId: string, settings: InstallSettings): Promise<string> {
  const result = await org.connection.tooling.sobject('PackageInstallRequest').create({
    SubscriberPackageVersionKey: versionId,
    EnableRss: settings.activate_remote_site_settings ?? true,
    NameConflictResolution: settings.name_conflict_resolution ?? 'Block',
    SecurityType: settings.security_type ?? 'FULL',
    ...settings.password && { Password: settings.password },
    ...settings.apex_compile_type && { ApexCompileType: settings.apex_compile_type },
    ...settings.upgrade_type && { UpgradeType: settings.upgrade_type },
  })
  if (result.success === false) throw new InstallFailure(result.errors?.map(error => error.message) ?? [], settings.password)
  if (!result.id) throw new NimbaError('PACKAGE_INSTALL_FAILED', 'Salesforce returned no installation ID. Check the org before retrying.')
  return result.id
}

const metadata = 'xmlns="http://soap.sforce.com/2006/04/metadata"'
const escape = (text: string) => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)

/** A namespace and number name a first-generation package, which only a metadata deployment can install. */
async function installByNumber(org: Org, { namespace, version }: { namespace: string; version: string }, settings: InstallSettings, signal?: AbortSignal) {
  const zip = new JSZip()
  zip.file('package.xml', `<?xml version="1.0" encoding="UTF-8"?>
<Package ${metadata}><types><members>${escape(namespace)}</members><name>InstalledPackage</name></types><version>${org.connection.version}</version></Package>`)
  zip.file(`installedPackages/${namespace}.installedPackage`, `<?xml version="1.0" encoding="UTF-8"?>
<InstalledPackage ${metadata}><versionNumber>${escape(version)}</versionNumber><activateRSS>${settings.activate_remote_site_settings ?? true}</activateRSS>\
<securityType>${settings.security_type ?? 'FULL'}</securityType>${settings.password ? `<password>${escape(settings.password)}</password>` : ''}</InstalledPackage>`)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const job = await beginJob(org, 'deploy')
  const { id } = await org.connection.metadata.deploy(bytes, { singlePackage: true, rollbackOnError: true })
  await job?.accepted(id)
  if (!id) throw new NimbaError('PACKAGE_INSTALL_FAILED', 'Salesforce did not start the deployment.')
  const result = await poll(async () => {
    const status = await org.connection.metadata.checkDeployStatus(id, true)
    return status.done ? status : undefined
  }, signal)
  await job?.finish(result.success)
  if (!result.success) {
    const problems = [result.details?.componentFailures ?? []].flat().flatMap(failure => failure.problem ? [failure.problem] : [])
    throw new InstallFailure(problems.length ? problems : [result.errorMessage || `Deployment ${id} ended as ${result.status}.`], settings.password)
  }
}
