import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { currentBranch } from '../github/checkout.js'
import type { Repository } from '../github/repository.js'
import { GitHubTask } from './github-task.js'

type Options = {
  source_branch?: string | null
  branch_prefix: string
  commit?: string
  skip_future_releases?: boolean
  update_future_releases?: boolean
  create_pull_request_on_conflict?: boolean
}

export class MergeBranch extends GitHubTask<Options> {
  static override description = 'Merge a commit into the feature branches that follow a branch, and open a pull request where it conflicts.'
  static override optionsSchema: OptionSpecs = {
    source_branch: { type: ['string', 'null'],
      description: "The branch the commit is on. Defaults to the repository's default branch, and HEAD means the one that is checked out. A feature branch updates its children, such as feature/a__b for feature/a. Any other branch updates every feature branch that is not a child." },
    branch_prefix: { type: 'string', required: true, minLength: 1, description: 'How the names of feature branches start.' },
    commit: { type: 'string', description: 'The commit to merge. Defaults to the one that is checked out.' },
    skip_future_releases: { type: 'boolean', default: true, description: 'Of the release branches, such as feature/12, update only the one with the lowest number.' },
    update_future_releases: { type: 'boolean', default: false, description: 'Update the later release branches when the source is the lowest one.' },
    create_pull_request_on_conflict: { type: 'boolean', default: true, description: 'Open a pull request for a branch that conflicts.' },
  }
  static override outputs = {
    merged: { type: 'array' as const, description: 'The branches that got the commit.' },
    conflicts: { type: 'array' as const, description: 'The branches that conflict with it.' },
  }

  async execute(): Promise<TaskResult> {
    const { source_branch: named, create_pull_request_on_conflict: openPull = true } = this.options
    const repository = await this.repository()
    const source = named === 'HEAD' ? await currentBranch(this.ctx.projectDir) : named ?? await repository.defaultBranch()
    if (!source) throw new NimbaError('NO_BRANCH', 'No branch is checked out. Set source_branch.')
    const { sha: commit } = await this.commit(repository, this.options.commit)
    const names = (await repository.list<{ name: string }>('branches')).map(({ name }) => name)
    if (!names.includes(source)) throw new NimbaError('BRANCH_NOT_FOUND', `${repository.url} has no branch ${source}.`)
    const [merged, conflicts]: [string[], string[]] = [[], []]
    for (const branch of branchesAfter(names, source, this.options)) {
      const { files = [] } = await repository.need<{ files?: unknown[] }>(`compare/${encodeURIComponent(branch)}...${commit}`)
      const result = files.length ? await repository.merge(branch, commit) : 'up to date'
      this.logger.info(`${branch}: ${result}.`)
      if (result === 'merged') merged.push(branch)
      if (result !== 'conflict') continue
      conflicts.push(branch)
      if (openPull) await this.openPull(repository, source, branch)
    }
    return { success: true, data: { merged, conflicts } }
  }

  private async openPull(repository: Repository, head: string, base: string) {
    const search = new URLSearchParams({ state: 'open', base, head: `${repository.owner}:${head}` })
    if ((await repository.list(`pulls?${search}`)).length) return this.logger.info(`${base} has a pull request from ${head} already.`)
    const { html_url } = await repository.post<{ html_url: string }>('pulls', {
      title: `Merge ${head} into ${base}`, head, base, body: 'An automated merge hit a conflict, so this pull request was opened.',
    })
    this.logger.info(`Opened ${html_url}`)
  }
}

/** The branches that get what is merged into `source`. */
function branchesAfter(names: string[], source: string, { branch_prefix: prefix, skip_future_releases = true, update_future_releases }: Options): string[] {
  const releaseOf = (name: string) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)) ? Number(name.slice(prefix.length)) : undefined
  const lowest = Math.min(...names.flatMap(name => releaseOf(name) ?? []))
  const isFuture = (name: string) => (releaseOf(name) ?? lowest) > lowest
  if (!source.startsWith(prefix)) {
    return names.filter(name => name !== source && name.startsWith(prefix) && !name.includes('__') && !(skip_future_releases && isFuture(name)))
  }
  const isChild = (name: string) => name.startsWith(`${source}__`) && !name.slice(source.length + 2).includes('__')
  return names.filter(name => isChild(name) || update_future_releases && releaseOf(source) === lowest && isFuture(name))
}
