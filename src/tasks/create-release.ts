import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { createRelease, tagFor } from '../github/releases.js'
import { dependencyOf } from '../packages/dependencies.js'
import { resolutionOptions, withDependencies, type ResolutionOptions } from './dependency-options.js'
import { GitHubTask } from './github-task.js'

type Options = ResolutionOptions & {
  version: string
  version_id?: string
  package_type: '1GP' | '2GP'
  tag_prefix: string
  prefix_beta: string
  message?: string
  release_content?: string
  dependencies?: unknown[]
  commit?: string
}

export class CreateRelease extends GitHubTask<Options> {
  static override description = 'Create a GitHub release for a package version, with a tag that records the version ID.'
  static override optionsSchema: OptionSpecs = {
    version: { type: 'string', required: true, minLength: 1, description: 'The number of the package version, which names the release.' },
    version_id: { type: 'string', pattern: '^04t\\w{12}(\\w{3})?$', description: 'The ID of the package version, which starts with 04t.' },
    package_type: { type: 'string', required: true, enum: ['1GP', '2GP'], description: 'The generation of the package.' },
    tag_prefix: { type: 'string', required: true, description: 'What the tag starts with, before the version number.' },
    prefix_beta: { type: 'string', required: true, description: 'How the tags of beta releases start. GitHub shows these as pre-releases.' },
    message: { type: 'string', description: 'The message of the tag. Defaults to "Release of version" and the number.' },
    release_content: { type: 'string', description: 'The text of the release.' },
    dependencies: { type: 'array', description: 'What this version needs, as in update_dependencies. The tag records the exact versions. github_release uses the dependencies of the project unless a step sets others.' },
    commit: { type: 'string', pattern: '^[0-9a-f]{40}$', description: 'The full ID of the commit to release. Defaults to the commit that is checked out.' },
    ...resolutionOptions,
  }
  static override outputs = {
    tag_name: { type: 'string' as const }, name: { type: 'string' as const }, dependencies: { type: 'array' as const },
  }

  async execute(): Promise<TaskResult> {
    const { version, version_id: versionId, package_type, tag_prefix, prefix_beta, release_content: body, dependencies: given = [] } = this.options
    const repository = await this.repository()
    const { sha: commit } = await this.commit(repository, this.options.commit)
    const { projectDir, devHub } = this.ctx
    const dependencies = await withDependencies(given, this.options, { projectDir, devHub, logger: this.logger }, async items => items.map(dependencyOf))
    const tag = tagFor(tag_prefix, version)
    const message = [
      this.options.message ?? `Release of version ${version}`,
      ...versionId ? [`version_id: ${versionId}`] : [],
      `package_type: ${package_type}`,
      ...dependencies.length ? [`dependencies: ${JSON.stringify(dependencies, null, 4)}`] : [],
    ].join('\n\n')
    const { url, created } = await createRelease(repository, { tag, name: version, commit, message, versionId, prerelease: tag.startsWith(prefix_beta), body }, this.ctx.signal)
    this.logger.info(`${created ? 'Created the release' : 'The release exists already:'} ${url}`)
    return { success: true, data: { tag_name: tag, name: version, dependencies } }
  }
}
