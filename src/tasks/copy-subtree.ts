import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { changesTo, type BranchChanges } from '../github/branch-content.js'
import { versionOfTag } from '../github/changes.js'
import { chosenRepository } from '../github/checkout.js'
import { createRelease, needTag, newestRelease, productionRelease, readTag, releaseOfTag } from '../github/releases.js'
import type { Repository } from '../github/repository.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { listOption, toList, type List } from '../options.js'
import { GitHubTask } from './github-task.js'

const Renames = z.array(z.strictObject({ local: z.string().min(1), target: z.string().min(1) }))
type Options = {
  repo_url: string
  branch: string
  tag_name?: string
  version?: 'latest' | 'latest_beta'
  ref?: string
  include?: List
  renames?: z.infer<typeof Renames>
  create_release?: boolean
  release_body?: boolean
  dry_run?: boolean
  prefix_beta: string
  prefix_release: string
}

export class CopySubtree extends GitHubTask<Options> {
  static override description = 'Copy folders of this repository to a branch of another one, with a release if wanted. The branch then holds those files and nothing else.'
  static override optionsSchema: OptionSpecs = {
    repo_url: { type: 'string', required: true, pattern: '^https?://', description: 'The address of the repository to copy to.' },
    branch: { type: 'string', required: true, minLength: 1, description: 'The branch to replace. It has to exist.' },
    tag_name: { type: 'string', minLength: 1, description: 'The tag to copy the files from. latest and latest_beta find the newest production and beta release.' },
    version: { type: 'string', enum: ['latest', 'latest_beta'], description: 'The older way to set tag_name, which it replaces.' },
    ref: { type: 'string', minLength: 1, description: 'A branch, tag or commit to copy the files from, instead of the tag.' },
    include: { ...listOption('The files and folders to copy.'), default: ['datasets/', 'documentation/', 'tasks/', 'unpackaged/'] },
    renames: { type: 'array', description: 'Files and folders that get another path in the other repository, each with a local and a target path.' },
    create_release: { type: 'boolean', default: false, description: 'Create the tag and its release in the other repository too.' },
    release_body: { type: 'boolean', default: false, description: 'Copy the text of the release. It can name things that are not public.' },
    dry_run: { type: 'boolean', default: false, description: 'Only log what would change.' },
    prefix_beta: { type: 'string', required: true, description: 'How the tags of beta releases start.' },
    prefix_release: { type: 'string', required: true, description: 'How the tags of production releases start.' },
  }

  async execute(): Promise<TaskResult> {
    const { repo_url, branch, create_release, dry_run } = this.options
    const [source, target] = [await this.repository(), chosenRepository(repo_url)]
    const tag = await this.tag(source)
    const ref = this.options.ref ?? (tag && `refs/tags/${tag}`)
    if (!ref) throw new NimbaError('INVALID_OPTIONS', 'Set tag_name or ref.')
    if (create_release && !tag) throw new NimbaError('INVALID_OPTIONS', 'A release needs a tag, so set tag_name.')
    const release = create_release ? await this.release(source, tag!) : undefined

    const changes = await changesTo(target, branch, await this.files(source, ref))
    this.report(changes)
    const { added, updated, deleted, head } = changes
    const changed = added.length + updated.length + deleted.length > 0
    const taken = release && await readTag(target, release.tag)
    // A run that stopped before the release finds its own tag here, on a branch that needs no change.
    if (taken && (changed || taken.commit !== head)) throw new NimbaError('RELEASE_EXISTS', `${target.url} already has the tag ${release.tag}. Nothing was changed.`)
    if (dry_run) return { success: true }

    const from = tag && !this.options.ref ? `tags/${tag}` : ref
    const commit = changed ? await changes.commit([`Published content from ref ${from}`, ...tag ? [`Tag ${tag}`] : []].join('\n\n')) : head
    if (changed) this.logger.info(`${branch} of ${target.url} is now at ${commit}.`)
    if (release) {
      const { url } = await createRelease(target, { ...release, commit }, this.ctx.signal).catch((error: unknown) => {
        throw new NimbaError('RELEASE_INCOMPLETE', `The files are in ${target.url} as commit ${commit}, but the release ${release.tag} is not finished. Run the task again to finish it. ${error instanceof Error ? error.message : error}`, { cause: error })
      })
      this.logger.info(`The release is at ${url}`)
    }
    return { success: true }
  }

  private async tag(source: Repository): Promise<string | undefined> {
    const { tag_name, version: named = tag_name, prefix_beta, prefix_release } = this.options
    if (named !== 'latest' && named !== 'latest_beta') return named
    const found = await (named === 'latest' ? productionRelease(source, prefix_release) : newestRelease(source, prefix_beta))
    if (!found) throw new NimbaError('RELEASE_NOT_FOUND', `${source.url} has no ${named === 'latest' ? 'production' : 'beta'} release.`)
    return found.tag_name
  }

  /** The release as the other repository should have it. */
  private async release(source: Repository, tag: string) {
    const release = await releaseOfTag(source, tag)
    if (!release) throw new NimbaError('RELEASE_NOT_FOUND', `${source.url} has no release for the tag ${tag}.`)
    const { message, versionId } = await needTag(source, tag)
    const { prefix_beta: beta, prefix_release: production, release_body } = this.options
    const name = [beta, production].some(prefix => tag.startsWith(prefix)) ? versionOfTag(tag, { beta, release: production }) : tag
    return { tag, name, message: message || `Release of version ${name}`, versionId, prerelease: release.prerelease, body: release_body ? release.body ?? '' : '' }
  }

  /** The chosen files of the source, under the paths they get in the target. */
  private files(source: Repository, ref: string): Promise<Map<string, Buffer>> {
    const { success, data: renames } = Renames.safeParse(this.options.renames ?? [])
    if (!success) throw new NimbaError('INVALID_OPTIONS', 'Give each of the renames a local and a target path.')
    return inTemporaryFolder(async folder => {
      await source.unpack(ref, folder)
      const files = new Map<string, Buffer>()
      const included = toList(this.options.include)
      for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
        const file = join(entry.parentPath, entry.name)
        const path = relative(folder, file).split(sep).join('/')
        if (!entry.isFile() || !included.some(name => isIn(path, name))) continue
        const renamed = renames.reduce((path, { local, target }) => isIn(path, local) ? without(target) + path.slice(without(local).length) : path, path)
        files.set(renamed, await readFile(file))
      }
      if (!files.size) throw new NimbaError('PATH_NOT_FOUND', `${source.url} has none of ${included.join(', ')} at ${ref}.`)
      return files
    })
  }

  private report({ added, updated, deleted }: BranchChanges) {
    for (const [what, paths] of [['Added', added], ['Updated', updated], ['Deleted', deleted]] as const) {
      if (paths.length) this.logger.info(`${what}:\n${paths.map(path => `  ${path}`).join('\n')}`)
    }
    if (!added.length && !updated.length && !deleted.length) this.logger.info('Nothing changed.')
  }
}

/** Whether a path is a file with this name, or anywhere in a folder with it. */
const isIn = (path: string, name: string) => path === without(name) || path.startsWith(`${without(name)}/`)
const without = (name: string) => name.replace(/\/$/, '')
