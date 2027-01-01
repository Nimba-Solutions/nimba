import { setTimeout as pause } from 'node:timers/promises'
import type { Logger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { poll } from '../salesforce/poll.js'
import { beginJob } from '../salesforce/jobs.js'
import { quote } from '../salesforce/soql.js'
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

/** What Salesforce answers while a new version is still spreading, or while another install holds the org. */
const temporary = [
  'This package is not yet available',
  'InstalledPackage version number',
  "The requested package doesn't yet exist or has been deleted",
  'unable to obtain exclusive access to this record',
  'invalid cross reference id',
]

/** Install a package version unless the org already has it. Returns whether it installed anything. */
export async function installPackage(org: Org, wanted: PackageVersion, settings: InstallSettings = {},
  { logger, signal, label, ...retry }: Partial<Retries> & { logger: Logger; signal?: AbortSignal; label?: string }): Promise<boolean> {
  const name = label ?? ('versionId' in wanted ? wanted.versionId : `${wanted.namespace} ${wanted.version}`)
  if (await isInstalled(org, wanted)) {
    logger.info(`${name} is already installed.`)
    return false
  }
  const { retries, retry_interval, retry_interval_add } = { ...defaultRetries, ...retry }
  logger.info(`Installing ${name}.`)
  for (let attempt = 0; ; attempt++) {
    try {
      await ('versionId' in wanted ? installById(org, wanted.versionId, settings, signal) : installByNumber(org, wanted, settings, signal))
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (attempt >= retries || !temporary.some(text => message.includes(text))) throw error
      const seconds = retry_interval + attempt * retry_interval_add
      logger.warn(`${name} cannot be installed yet. Trying again in ${seconds} seconds.`)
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
  const job = await beginJob(org, 'install')
  const id = running?.Id ?? await requestInstall(org, versionId, settings)
  await job?.accepted(id)
  await poll(async () => {
    const [request] = await requests(`Id = ${quote(id)}`)
    if (request?.Status === 'SUCCESS') {
      await job?.finish(true)
      return true
    }
    // Salesforce can report UNKNOWN for a while. Only ERROR is final.
    if (request && request.Status !== 'ERROR') return undefined
    if (request?.Status === 'ERROR') await job?.finish(false)
    const reasons = request?.Errors?.errors.map(error => error.message).join('\n')
    throw new NimbaError('PACKAGE_INSTALL_FAILED', reasons || `Install request ${id} ended as ${request?.Status ?? 'missing'}.`)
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
  if (!result.success) throw new NimbaError('PACKAGE_INSTALL_FAILED', result.errors.map(error => error.message).join('\n'))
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
    const problems = [result.details?.componentFailures ?? []].flat().map(failure => failure.problem).filter(Boolean)
    throw new NimbaError('PACKAGE_INSTALL_FAILED', problems.join('\n') || result.errorMessage || `Deployment ${id} ended as ${result.status}.`)
  }
}
