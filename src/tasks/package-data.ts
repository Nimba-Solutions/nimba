import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { currentCommit, originRepository, pushedCommit } from '../github/checkout.js'
import { packageOfCommit } from '../github/resolution.js'
import { dependenciesOf } from '../packages/create.js'
import { OrgTask } from './task.js'

export class PackageDataFromCommitStatus extends OrgTask<{ context: string; version_id?: string }> {
  static override description = 'Find the test package that a build made from the checked out commit, and the versions it needs.'
  static override optionsSchema: OptionSpecs = {
    context: { type: 'string', required: true, minLength: 1, description: 'The name of the commit status that records the package version.' },
    version_id: { type: 'string', pattern: '^04t\\w{12}(\\w{3})?$', description: 'The ID of the version, to look up only what it needs.' },
  }
  static override outputs = {
    version_id: { type: 'string' as const },
    dependencies: { type: 'array' as const, description: 'The versions it needs, each as a version_id.' },
  }

  async execute(): Promise<TaskResult> {
    const { version_id = await this.builtVersion() } = this.options
    const dependencies = await dependenciesOf(this.org, version_id)
    this.logger.info(`The package version is ${version_id}, and it needs ${dependencies.length} others.`)
    return { success: true, data: { version_id, dependencies: dependencies.map(id => ({ version_id: id })) } }
  }

  private async builtVersion(): Promise<string> {
    const { context } = this.options
    const repository = await originRepository(this.ctx.projectDir)
    const { sha } = await pushedCommit(repository, await currentCommit(this.ctx.projectDir))
    const versionId = await packageOfCommit(repository, sha, context)
    if (!versionId) throw new NimbaError('PACKAGE_NOT_FOUND', `The commit ${sha} has no successful "${context}" status with a package version ID. Build the test package first.`)
    return versionId
  }
}
