import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { loadRawYaml, type Logger } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Release } from '../github/releases.js'
import { Repository } from '../github/repository.js'
import { projectFiles, resolveRelease, taggedRelease, type Resolution } from '../github/resolution.js'
import type { Org } from '../salesforce/org.js'
import { download, unpack } from './archive.js'
import type { PackageVersion } from './install.js'
import { readSfdxProject } from './sfdx-project.js'

const text = z.string().min(1)
const insideRepository = text.transform(path => path.replaceAll('\\', '/')).refine(path => !/^\/|^[A-Za-z]:|(^|\/)\.\.(\/|$)/.test(path))
const repository = text.transform(value => /^[\w-]+\/[\w.-]+$/.test(value) ? `https://github.com/${value}` : value.replace(/\/$/, '')).pipe(z.url())
const names = { package_name: text.optional(), password_env_name: text.optional() }
const source = { namespace_inject: text.optional(), namespace_strip: text.optional(), unmanaged: z.boolean().optional() }

const PinsSchema = z.array(z.preprocess(currentKeys, z.strictObject({ github: repository, tag: text })))
/** YAML reads 1.0 without quotes as the number 1, and every package version has a minor part. */
const version = z.union([text, z.number().transform(number => Number.isInteger(number) ? number.toFixed(1) : String(number))])
const DependencySchema = z.preprocess(currentKeys, z.union([
  z.strictObject({ project: insideRepository, package_directory: text.optional(), password_env_names: z.record(z.string(), text).optional() }),
  z.strictObject({ version_id: z.string().regex(/^04t\w{12}(\w{3})?$/), version_number: text.optional(), ...names }),
  z.strictObject({ namespace: text, version, version_id: text.optional(), ...names }),
  z.strictObject({ zip_url: z.url(), subfolder: text.optional(), ...source }),
  z.strictObject({ github: repository, ref: text, subfolder: text.optional(), ...source }),
  z.strictObject({ github: repository, tag: text.optional(), subfolder: text, ...source }),
  z.strictObject({
    github: repository, tag: text.optional(), password_env_name: text.optional(), ...source,
    skip: z.union([text.transform(folder => [folder]), z.array(text)]).default([]),
  }),
]))
type Dependency = z.infer<typeof DependencySchema>
type RepositoryDependency = Extract<Dependency, { skip: string[] }>

/** Older projects name a repository by owner and name. */
function currentKeys(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('repo_owner' in value && 'repo_name' in value)) return value
  const { repo_owner, repo_name, ...rest } = value
  return { github: `https://github.com/${repo_owner}/${repo_name}`, ...rest }
}

const RemoteProjectSchema = z.object({
  project: z.object({
    package: z.object({ name: z.string().nullish(), namespace: z.string().nullish(), directory: z.string().nullish() }).nullish(),
    unpackaged_directory: z.string().nullish(),
    dependencies: z.array(z.unknown()).nullish(),
  }).nullish(),
})

/** One thing to put in the org. The label says exactly what it is, and the name is for a customer. */
export type Installation =
  | { type: 'package'; label: string; name: string; version: PackageVersion; versionId?: string; versionNumber?: string; packageName?: string; password_env_name?: string }
  | { type: 'source'; label: string; name: string; projectDir: string; path?: string; namespace_inject?: string; namespace_strip?: string; unmanaged?: boolean }
export type Ignored = { github?: string; namespace?: string }

/** These are not part of an Installation, because its other fields are the options of the deployment. */
const packageNames = new WeakMap<Installation, string>()
const origins = new WeakMap<Installation, { github: string; ref: string } | { zip_url: string }>()
/** The name of the unlocked package that holds the source of a dependency. It is the one that CumulusCI gives it, so both find the same package. */
export const packageNameOf = (item: Installation) => packageNames.get(item) ?? item.name

/** The entry of `dependencies` that means exactly this item, at whatever time it is read. */
export function dependencyOf(item: Installation): Record<string, unknown> {
  const entry = item.type === 'package'
    ? { ...'versionId' in item.version ? { version_id: item.version.versionId, version_number: item.versionNumber } : { ...item.version, version_id: item.versionId }, package_name: item.packageName, password_env_name: item.password_env_name }
    : { ...origins.get(item), subfolder: item.path, namespace_inject: item.namespace_inject, namespace_strip: item.namespace_strip, unmanaged: item.unmanaged }
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))
}

/** Turn dependencies into what to install, in order, with the dependencies of each repository before it. */
export async function resolveDependencies(dependencies: readonly unknown[], { projectDir: ownFolder, workspace, token, resolution, pins: given = [], ignore = [], devHub, logger }: {
  projectDir: string
  /** An empty folder for downloaded source. It must exist until the source is deployed. */
  workspace: string
  token: () => Promise<string | undefined>
  resolution: Resolution
  /** The project's `dependency_pins`: the tag to use for a repository, wherever it appears. */
  pins?: readonly unknown[]
  ignore?: readonly Ignored[]
  /** Knows the versions that an sfdx-project.json names by number. */
  devHub: () => Promise<Org>
  logger: Logger
}): Promise<Installation[]> {
  const wanted = dependencies.map(read)
  const pins = readPins(given)
  /** What each package from an sfdx-project.json is, because two of them can disagree. */
  const listed = new Map<Installation, { packageId?: string; origin: string }>()
  // Another repository can name any host, so only the hosts that this project names get the token.
  const trusted = new Set(wanted.flatMap(dependency => 'github' in dependency ? [new URL(dependency.github).host] : []))
  const repositoryAt = (url: string) => new Repository(url, async host => trusted.has(host) ? token() : undefined)
  const ignoredRepositories = ignore.flatMap(entry => entry.github ? [repository.parse(entry.github)] : [])
  const folders = new Map<string, Promise<string>>()

  /** Download each archive once. */
  const folder = (key: string, fill: (directory: string) => Promise<void>): Promise<string> => {
    const directory = join(workspace, String(folders.size))
    if (!folders.has(key)) folders.set(key, fill(directory).then(() => directory))
    return folders.get(key)!
  }
  const from = (origin: { github: string; ref: string } | { zip_url: string }, item: Installation, path?: string): Installation => {
    origins.set(item, origin)
    packageNames.set(item, ['github' in origin ? pathOf(origin.github) : origin.zip_url, path].filter(Boolean).join(' '))
    return item
  }
  const checkout = (url: string, ref: string) => folder(`${url}@${ref}`, directory => repositoryAt(url).unpack(ref, directory))
  const releaseOf = (url: string, tag: string | undefined): Promise<Release> => {
    const pin = pins.get(url)
    if (!pin) return resolveRelease(repositoryAt(url), tag, resolution)
    if (tag && tag !== pin) throw new NimbaError('INVALID_DEPENDENCY', `dependency_pins gives ${url} the tag ${pin}, and a dependency gives it the tag ${tag}.`)
    logger.info(`Using the pinned tag ${pin} of ${url}.`)
    return taggedRelease(repositoryAt(url), pin)
  }

  /** YAML reads 1.10 without quotes as the number 1.1, and nothing in the file shows it afterwards. */
  function read(entry: unknown): Dependency {
    const dependency = parse(entry)
    if (typeof (entry as { version?: unknown }).version === 'number' && 'version' in dependency) {
      logger.warn(`The version ${dependency.version} of ${dependency.namespace} has no quotes. Write it as "${dependency.version}", because 1.10 without quotes means 1.1.`)
    }
    return dependency
  }

  /** `home` is the folder of the repository that lists the entries. */
  async function expandAll(entries: readonly Dependency[], parents: readonly string[], home: string): Promise<Installation[]> {
    const found: Installation[] = []
    for (const entry of entries) found.push(...await expand(entry, parents, home))
    return found
  }

  async function expand(entry: Dependency, parents: readonly string[], home: string): Promise<Installation[]> {
    if ('project' in entry) {
      const origin = parents.at(-1) ?? ''
      return (await readSfdxProject(entry, { folder: home, origin, devHub })).map(({ versionId, packageId, label, password_env_name }) => {
        const item: Installation = { type: 'package', label, name: label, version: { versionId }, password_env_name }
        listed.set(item, { packageId, origin: [entry.project, origin].filter(Boolean).join(' of ') })
        return item
      })
    }
    if ('github' in entry && ignoredRepositories.includes(entry.github)) return []
    if ('namespace' in entry && ignore.some(({ namespace }) => namespace === entry.namespace)) return []
    if ('skip' in entry) return expandRepository(entry, parents)
    if ('zip_url' in entry) {
      const { zip_url, subfolder, ...rest } = entry
      const projectDir = await folder(zip_url, async directory => unpack(await (await download(zip_url)).arrayBuffer(), directory))
      const name = [basename(new URL(zip_url).pathname, '.zip'), subfolder].filter(Boolean).join(' ')
      return [from({ zip_url }, { type: 'source', label: [zip_url, subfolder].filter(Boolean).join(' '), name, projectDir, path: subfolder ?? await sourceFolder(projectDir), ...rest }, subfolder)]
    }
    if ('github' in entry) {
      const { github: url, subfolder, namespace_inject, namespace_strip, unmanaged } = entry
      const ref = 'ref' in entry ? entry.ref : (await releaseOf(url, entry.tag)).commit
      const projectDir = await checkout(url, ref)
      const label = `${[url, subfolder].filter(Boolean).join('/')} at ${ref}`
      const name = [nameOf(url), subfolder].filter(Boolean).join(' ')
      return [from({ github: url, ref }, { type: 'source', label, name, projectDir, path: subfolder ?? await sourceFolder(projectDir), namespace_inject, namespace_strip, unmanaged }, subfolder)]
    }
    return [packageOf(entry)]
  }

  async function expandRepository(entry: RepositoryDependency, parents: readonly string[]): Promise<Installation[]> {
    const { github: url, tag, skip, password_env_name, unmanaged = false, namespace_inject, namespace_strip } = entry
    if (parents.includes(url)) throw new NimbaError('DEPENDENCY_CYCLE', `A dependency needs itself: ${[...parents, url].join(' -> ')}.`)
    logger.info(`Reading the dependencies of ${url}.`)
    const release = await releaseOf(url, tag)
    const projectDir = await checkout(url, release.commit)
    const project = await projectIn(projectDir)
    if (!project) throw new NimbaError('INVALID_DEPENDENCY', `${url} has no nimba.yml. To deploy part of it, set a subfolder.`)
    const namespace = project.package?.namespace || undefined
    const label = `${url} ${release.name ?? release.commit}`
    const name = project.package?.name || nameOf(url)
    const versioned = [name, release.name].filter(Boolean).join(' ')
    const unpackaged = project.unpackaged_directory || 'unpackaged'
    const origin = { github: url, ref: release.commit }
    const bundles = async (path: string, options: object): Promise<Installation[]> =>
      (await folderNames(join(projectDir, path))).map(name => `${path}/${name}`).filter(bundle => !skip.includes(bundle))
        .map(bundle => from(origin, { type: 'source', label: `${label} ${bundle}`, name: `${name} ${basename(bundle)}`, projectDir, path: bundle, ...options }, bundle))
    const managed = !!namespace && !unmanaged
    const ownPackage = { packageName: project.package?.name || undefined, versionNumber: release.name }
    return [
      ...await expandAll((project.dependencies ?? []).map(read), [...parents, url], projectDir),
      ...await bundles(`${unpackaged}/pre`, { unmanaged: true }),
      managed || (release.versionId && !unmanaged)
        ? { type: 'package', label, name: versioned, version: releasedPackage(release, namespace, url), versionId: release.versionId, ...ownPackage, password_env_name }
        : from(origin, { type: 'source', label, name: versioned, projectDir, path: await sourceFolder(projectDir), unmanaged: true, namespace_inject, namespace_strip }),
      ...await bundles(`${unpackaged}/post`, managed ? { unmanaged: false, namespace_inject: namespace } : { unmanaged: true, namespace_strip: namespace }),
    ]
  }

  const all = withoutRepeats(await expandAll(wanted, [], ownFolder), listed)
  return [...new Map(all.map(item => [identity(item), item])).values()]
}

/**
 * Join each package version that an sfdx-project.json lists with the same version elsewhere, at the place of the first.
 * What another dependency says about it wins, because the file says nothing about how to install it.
 */
function withoutRepeats(items: readonly Installation[], listed: ReadonlyMap<Installation, { packageId?: string; origin: string }>): Installation[] {
  // An ID is the same with 15 or 18 characters.
  const short = (id: string) => id.slice(0, 15)
  const idOf = (item: Installation) => {
    const id = item.type === 'source' ? undefined : 'versionId' in item.version ? item.version.versionId : item.versionId
    return id && short(id)
  }
  const packages = new Map<string, Installation>()
  for (const [item, { packageId, origin }] of listed) {
    if (!packageId) continue
    const other = packages.get(short(packageId))
    if (other && idOf(other) !== idOf(item)) {
      throw new NimbaError('INVALID_DEPENDENCY', `${listed.get(other)!.origin} needs ${other.label}, and ${origin} needs ${item.label} of the same package. Make them agree, or name one package_directory.`)
    }
    packages.set(short(packageId), item)
  }
  const byId = Map.groupBy(items, idOf)
  return items.flatMap(item => {
    const same = byId.get(idOf(item))!
    if (idOf(item) === undefined || !same.some(other => listed.has(other))) return [item]
    if (same[0] !== item) return []
    const keys = [...new Set(same.flatMap(other => other.type === 'package' && other.password_env_name ? [other.password_env_name] : []))]
    if (keys.length > 1) throw new NimbaError('INVALID_DEPENDENCY', `${item.label} has more than one variable for its installation key: ${keys.join(', ')}.`)
    return [{ ...same.find(other => !listed.has(other)) ?? item, password_env_name: keys[0] } as Installation]
  })
}

function readPins(given: readonly unknown[]): ReadonlyMap<string, string> {
  const { data, error } = PinsSchema.safeParse(given)
  if (!data) throw new NimbaError('INVALID_DEPENDENCY', `dependency_pins is not valid. Each pin needs a github and a tag.\n${z.prettifyError(error)}`)
  // The first pin of a repository is the one that CumulusCI takes.
  return new Map(data.toReversed().map(({ github, tag }) => [github, tag]))
}

function parse(value: unknown): Dependency {
  const { success, data } = DependencySchema.safeParse(value)
  if (!success) throw new NimbaError('INVALID_DEPENDENCY', `Nimba does not understand this dependency: ${JSON.stringify(value)}.`)
  return data
}

function packageOf(entry: Exclude<Dependency, { github: string } | { zip_url: string } | { project: string }>): Installation {
  if ('namespace' in entry) {
    const { namespace, version, version_id: versionId, package_name: packageName, password_env_name } = entry
    const label = `${packageName ?? namespace} ${version}`
    return { type: 'package', label, name: label, version: { namespace, version }, versionId, packageName, password_env_name }
  }
  const { version_id: versionId, version_number, package_name, password_env_name } = entry
  const label = [package_name, version_number ?? versionId].filter(Boolean).join(' ')
  return { type: 'package', label, name: label, version: { versionId }, versionNumber: version_number, packageName: package_name, password_env_name }
}

/** The package version of a release. `url` is its repository. */
export function releasedPackage({ name, versionId, secondGeneration }: Release, namespace: string | undefined, url: string): PackageVersion {
  if (versionId && (secondGeneration || !namespace)) return { versionId }
  if (!name) throw new NimbaError('RELEASE_NOT_FOUND', `${url} has a managed package but no release.`)
  if (!namespace) throw new NimbaError('NAMESPACE_REQUIRED', `The release ${name} of ${url} names no package version ID, so set the namespace of the package.`)
  return { namespace, version: name }
}

/** What an item installs, whichever way a project referred to it. */
const identity = (item: Installation) => JSON.stringify(item.type === 'package' ? item.version
  : [item.projectDir, item.path, item.namespace_inject, item.namespace_strip, item.unmanaged])

const nameOf = (url: string) => basename(url, '.git')
/** `owner/name` of a repository. */
const pathOf = (url: string) => new URL(url).pathname.slice(1).replace(/\.git$/, '')
const exists = (path: string) => stat(path).then(() => true, () => false)

/** What a repository says about itself, or undefined when it says nothing. */
async function projectIn(projectDir: string) {
  for (const name of projectFiles) {
    const file = join(projectDir, name)
    if (await exists(file)) return RemoteProjectSchema.parse(loadRawYaml(file)).project ?? {}
  }
  return undefined
}

/** The folder with the project's own source, or undefined when sfdx-project.json names it. */
async function sourceFolder(projectDir: string): Promise<string | undefined> {
  const configured = (await projectIn(projectDir))?.package?.directory
  const folder = configured || 'src'
  // A project in source format can name a folder that a conversion writes, and that its repository does not have.
  if (await exists(join(projectDir, configured ? folder : 'src/package.xml'))) return folder
  return await exists(join(projectDir, 'sfdx-project.json')) ? undefined : folder
}

async function folderNames(path: string): Promise<string[]> {
  if (!await exists(path)) return []
  return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
}
