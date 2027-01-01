import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { loadRawYaml, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { currentBranch, currentCommit } from '../github/checkout.js'
import { releaseOfTag, versionOf, type PublishedRelease } from '../github/releases.js'
import { Repository } from '../github/repository.js'
import { projectFiles, resolveRelease } from '../github/resolution.js'
import { csv, dictionaryTables, readSchema, type DocumentedPackage, type SchemaVersion } from '../metadata/data-dictionary.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { exists } from '../metadata/source.js'
import { gitHubToken } from '../services/github.js'
import { GitHubTask } from './github-task.js'

type Options = {
  object_path?: string; field_path?: string; include_dependencies?: boolean; additional_dependencies?: unknown[]; include_prerelease?: boolean; include_protected_schema?: boolean
  project_name?: string | null; package?: Package; dependencies?: unknown[] | null; prefix_release?: string
}
type Package = { name?: string | null; name_managed?: string | null; namespace?: string | null }
type Documented = { repository: Repository; name: string; namespace?: string | null; prefix: string }

/** What a repository says about itself in nimba.yml or cumulusci.yml. */
const Settings = z.object({
  project: z.object({
    package: z.object({ name: z.string().nullish(), name_managed: z.string().nullish(), namespace: z.string().nullish(), directory: z.string().nullish() }).nullish(),
    git: z.object({ prefix_release: z.string().nullish() }).nullish(),
    unpackaged_directory: z.string().nullish(),
    dependencies: z.array(z.unknown()).nullish(),
  }).nullish(),
}).nullish()

export class GenerateDataDictionary extends GitHubTask<Options> {
  static override description = 'List the objects and fields of the package in two CSV files, with the release that brought, changed or removed each one.'
  static override optionsSchema: OptionSpecs = {
    object_path: { type: 'string', description: 'The CSV file for the objects. Defaults to the name of the project and "Objects.csv".' },
    field_path: { type: 'string', description: 'The CSV file for the fields. Defaults to the name of the project and "Fields.csv".' },
    include_dependencies: { type: 'boolean', default: true, description: 'Include the packages that the project depends on, when they come from GitHub.' },
    additional_dependencies: { type: 'array', description: 'More GitHub repositories to include, written as in project.dependencies.' },
    include_prerelease: { type: 'boolean', default: false, description: 'Include the checked out branch, as it is on GitHub, as Prerelease. This leaves out the dependencies.' },
    include_protected_schema: { type: 'boolean', default: false, description: 'Include objects, custom settings and custom metadata types that are protected.' },
    project_name: { type: ['string', 'null'], description: 'The name of the project.' },
    package: { type: 'object', description: 'The package, with name and namespace.' },
    dependencies: { type: ['array', 'null'], description: 'The dependencies of the project.' },
    prefix_release: { type: 'string', default: 'release/', description: 'How the tags of production releases start.' },
  }
  static override outputs = { object_path: { type: 'string' as const, description: 'The CSV file with the objects.' }, field_path: { type: 'string' as const, description: 'The CSV file with the fields.' } }

  async execute(): Promise<TaskResult> {
    const { include_prerelease, include_dependencies = true, additional_dependencies = [], dependencies, prefix_release: prefix = 'release/', package: own = {} } = this.options
    if (include_prerelease && additional_dependencies.length) throw new NimbaError('INVALID_OPTIONS', 'Use additional_dependencies without include_prerelease.')
    const name = this.options.project_name ?? own.name ?? 'Package'
    const { object_path = `${name} Objects.csv`, field_path = `${name} Fields.csv` } = this.options

    const extra = additional_dependencies.map(entry => {
      const url = repositoryUrl(entry)
      if (!url) throw new NimbaError('INVALID_OPTIONS', `additional_dependencies takes only GitHub repositories, not ${JSON.stringify(entry)}.`)
      return url
    })
    const known = include_dependencies && !include_prerelease ? (dependencies ?? []).flatMap(entry => repositoryUrl(entry) ?? []) : []
    const documented = [{ repository: await this.repository(), name: own.name ?? name, namespace: own.namespace, prefix }, ...await this.dependencies([...known, ...extra])]
    const packages: DocumentedPackage[] = []
    for (const one of documented) packages.push({ name: one.name, versions: await this.versions(one) })
    if (include_prerelease) packages[0]!.versions.push(await this.prerelease(documented[0]!))

    const { objects, fields } = dictionaryTables(packages)
    for (const [path, rows] of [[object_path, objects], [field_path, fields]] as const) {
      const file = resolve(this.ctx.projectDir, path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, csv(rows))
      this.logger.info(`Wrote ${rows.length - 1} row(s) to ${path}.`)
    }
    return { success: true, data: { object_path, field_path } }
  }

  /** Every production release, which GitHub marks as neither a draft nor a pre-release. */
  private async versions(documented: Documented): Promise<SchemaVersion[]> {
    const { repository, name, prefix } = documented
    // GitHub lists only the last 1,000 releases, betas included, but every tag.
    const tags = await repository.list<{ ref: string }>(`git/matching-refs/tags/${encodeURIComponent(prefix)}`)
    const versions: SchemaVersion[] = []
    for (const { ref } of tags) {
      const tag = ref.slice('refs/tags/'.length)
      const release: (PublishedRelease & { prerelease?: boolean }) | undefined = await releaseOfTag(repository, tag)
      if (!release || release.draft || release.prerelease) continue
      const number = versionOf(tag, prefix)
      this.logger.info(`Reading ${name} ${number}.`)
      versions.push({ number, schema: await this.schema(documented, tag) })
    }
    return versions
  }

  private async prerelease(documented: Documented): Promise<SchemaVersion> {
    const { projectDir } = this.ctx
    const ref = await currentBranch(projectDir) ?? await currentCommit(projectDir)
    this.logger.info(`Reading ${documented.name} from ${ref}.`)
    return { schema: await this.schema(documented, ref) }
  }

  private schema({ repository, namespace }: Documented, ref: string) {
    return inTemporaryFolder(async folder => {
      await repository.unpack(ref, folder)
      const settings = await settingsIn(folder)
      return readSchema(folder, {
        namespace, directory: settings.package?.directory || 'src', unpackaged: settings.unpackaged_directory || 'unpackaged', includeProtected: this.options.include_protected_schema ?? false,
      })
    })
  }

  /** The repositories at these addresses, and those that they depend on, each once. */
  private async dependencies(urls: readonly string[]): Promise<Documented[]> {
    // Another repository can name any host, so only the hosts that this project names get the token.
    const trusted = new Set(urls.map(url => new URL(url).host))
    let token: Promise<string | undefined> | undefined
    const tokenFor = async (host: string) => trusted.has(host) ? token ??= gitHubToken() : undefined
    const found = new Map<string, Documented>()
    const left = [...urls]
    for (let url = left.shift(); url; url = left.shift()) {
      if (found.has(url)) continue
      const repository = new Repository(url, tokenFor)
      const { commit } = await resolveRelease(repository, undefined, { strategy: 'production' })
      const { package: own, git, dependencies } = await inTemporaryFolder(async folder => {
        await repository.unpack(commit, folder)
        return settingsIn(folder)
      })
      found.set(url, { repository, name: own?.name_managed || own?.name || 'Package', namespace: own?.namespace, prefix: git?.prefix_release || 'release/' })
      left.push(...(dependencies ?? []).flatMap(entry => repositoryUrl(entry) ?? []))
    }
    return [...found.values()]
  }
}

async function settingsIn(folder: string) {
  for (const name of projectFiles) {
    const file = join(folder, name)
    if (await exists(file)) return Settings.parse(loadRawYaml(file))?.project ?? {}
  }
  return {}
}

/** The address of a repository that a dependency names whole. Its subfolders, packages and zip files hold no releases. */
function repositoryUrl(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null || 'subfolder' in entry) return undefined
  const { github, repo_owner, repo_name } = entry as Record<string, unknown>
  const address = github ?? (repo_owner && repo_name ? `${repo_owner}/${repo_name}` : undefined)
  if (typeof address !== 'string') return undefined
  return /^[\w-]+\/[\w.-]+$/.test(address) ? `https://github.com/${address}` : address.replace(/(\.git|\/)$/, '')
}
