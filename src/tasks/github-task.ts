import { BaseTask } from '@db-lyon/flowkit'
import { currentCommit, originRepository, pushedCommit } from '../github/checkout.js'
import type { Repository } from '../github/repository.js'
import type { NimbaContext } from './task.js'

/** A task that works on the GitHub repository of the project and needs no org. */
export abstract class GitHubTask<Options> extends BaseTask<Options> {
  declare protected ctx: NimbaContext
  get taskName() { return this.constructor.name }

  protected repository = () => originRepository(this.ctx.projectDir)

  /** The commit to work on: the chosen one, or the one that is checked out. */
  protected async commit<T extends { sha: string }>(repository: Repository, chosen?: string): Promise<T> {
    return pushedCommit<T>(repository, chosen ?? await currentCommit(this.ctx.projectDir))
  }
}
