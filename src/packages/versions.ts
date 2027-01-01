import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'

export type Version = { major: number; minor: number; patch: number; build?: number; beta: boolean }
export type InstalledPackage = Version & { packageId: string; namespace: string | null; versionId: string }

/** Read `1.2`, `1.2.3`, `1.2.3.4`, `1.2 (Beta 4)` or `1.2b4`. */
export function parseVersion(text: string): Version {
  const match = /^(\d+)\.(\d+)(?:\.(\d+)(?:\.(\d+))?)?(?: \(Beta (\d+)\)|b(\d+))?$/.exec(text)
  if (!match) throw new NimbaError('INVALID_VERSION', `"${text}" is not a package version. Write one as 1.2, 1.2.3 or 1.2 (Beta 4).`)
  const [major, minor, patch, build, named, short] = match.slice(1).map(part => part === undefined ? undefined : Number(part))
  const beta = named ?? short
  return { major: major!, minor: minor!, patch: patch ?? 0, build: beta ?? build, beta: beta !== undefined }
}

const compareNumbers = (a: Version, b: Version) => a.major - b.major || a.minor - b.minor || a.patch - b.patch

/** Negative when `a` is the older one. A release is newer than every beta of its number. */
export const compareVersions = (a: Version, b: Version) =>
  compareNumbers(a, b) || Number(b.beta) - Number(a.beta) || (a.build ?? 0) - (b.build ?? 0)

/** Whether `installed` is `wanted` or newer. The build number counts only between betas. */
export function satisfies(installed: Version, wanted: Version): boolean {
  const difference = compareNumbers(installed, wanted)
  if (difference) return difference > 0
  return !installed.beta || (wanted.build !== undefined && installed.build! >= wanted.build)
}

type Row = {
  SubscriberPackage: { Id: string; NamespacePrefix: string | null }
  SubscriberPackageVersionId: string
  SubscriberPackageVersion: { MajorVersion: number; MinorVersion: number; PatchVersion: number; BuildNumber: number; IsBeta: boolean }
}

export async function installedPackages(org: Org): Promise<InstalledPackage[]> {
  const fields = ['MajorVersion', 'MinorVersion', 'PatchVersion', 'BuildNumber', 'IsBeta'].map(field => `SubscriberPackageVersion.${field}`)
  const rows = await org.query<Row>(
    `SELECT SubscriberPackage.Id, SubscriberPackage.NamespacePrefix, SubscriberPackageVersionId, ${fields.join(', ')} FROM InstalledSubscriberPackage`, { tooling: true })
  return rows.map(({ SubscriberPackage, SubscriberPackageVersionId, SubscriberPackageVersion: version }) => ({
    packageId: SubscriberPackage.Id, namespace: SubscriberPackage.NamespacePrefix, versionId: SubscriberPackageVersionId,
    major: version.MajorVersion, minor: version.MinorVersion, patch: version.PatchVersion, build: version.BuildNumber, beta: version.IsBeta,
  }))
}
