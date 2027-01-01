import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { currentBranch } from '../github/checkout.js'
import { mergeBlocks, newline, pullLink, readSections, unnoted, writeLines, writeNotes, writeUnnoted, type Sections, type PullRequest } from '../github/notes.js'
import type { Repository } from '../github/repository.js'
import { GitHubTask } from './github-task.js'

type Options = { branch_name?: string; build_notes_label?: string; force?: boolean; prefix_feature: string; parsers: Sections }
const unaggregated = '# Unaggregated Pull Requests'
const intro = 'Notes From Child PRs'

export class ParentPullRequestNotes extends GitHubTask<Options> {
  static override description = 'Carry the notes of a merged child pull request over to the pull request of its parent branch.'
  static override optionsSchema: OptionSpecs = {
    branch_name: { type: 'string', description: 'The parent branch. Defaults to the one that is checked out.' },
    build_notes_label: { type: 'string', default: 'Build Change Notes',
      description: 'The label that makes the task write the text of the parent pull request again from all its children. Without the label, the task adds a link to the child.' },
    force: { type: 'boolean', default: false, description: 'Write the text again whatever the label, branch and commit are.' },
    prefix_feature: { type: 'string', required: true, minLength: 1, description: 'How the names of feature branches start.' },
    parsers: { type: 'object', required: true, description: 'The sections of the notes, in order. Each has a title, and a kind: lines, issues or install.' },
  }

  async execute(): Promise<TaskResult> {
    const { force, prefix_feature, build_notes_label: label = 'Build Change Notes' } = this.options
    const branch = this.options.branch_name ?? await currentBranch(this.ctx.projectDir)
    if (!branch) throw new NimbaError('NO_BRANCH', 'No branch is checked out. Set branch_name.')
    if (!force && (!branch.startsWith(prefix_feature) || branch.includes('__'))) return this.skip(`${branch} is not a parent feature branch.`)
    const repository = await this.repository()
    const commit = await this.commit<{ sha: string; parents: unknown[] }>(repository)
    if (!force && commit.parents.length < 2) return this.skip('The commit is not a merge.')
    const main = await repository.defaultBranch()
    const search = new URLSearchParams({ state: 'open', base: main, head: `${repository.owner}:${branch}` })
    const [parent] = await repository.list<PullRequest>(`pulls?${search}`)
    if (!parent) return this.skip(`${branch} has no open pull request into ${main}.`)
    const body = force || parent.labels.some(({ name }) => name === label)
      ? await this.aggregate(repository, branch, main) : await this.addLink(repository, parent, branch, commit.sha)
    if (body === undefined || body === parent.body) return this.skip(`Pull request ${parent.number} needs no change.`)
    await repository.patch(`pulls/${parent.number}`, { body })
    this.logger.info(`Changed ${parent.html_url}`)
    return { success: true }
  }

  private skip(reason: string): TaskResult {
    this.logger.info(reason)
    return { success: true }
  }

  /** The notes of every merged child, or undefined when there is none. */
  private async aggregate(repository: Repository, branch: string, main: string): Promise<string | undefined> {
    const pulls = await repository.list<PullRequest>(`pulls?${new URLSearchParams({ state: 'closed', base: branch })}`)
    const children = pulls.filter(({ merged_at, head }) => merged_at && head.ref !== main)
    if (!children.length) return undefined
    const sections = readSections(this.options.parsers)
    const { blocks } = await writeNotes(repository, children, sections, true)
    blocks.set(intro, writeLines(intro, children, true))
    blocks.set(unnoted, writeUnnoted(children, [undefined, ...sections.map(({ title }) => title)]))
    return mergeBlocks('', blocks)
  }

  /** The text of the parent with a link to the child that this commit merged. */
  private async addLink(repository: Repository, parent: PullRequest, branch: string, commit: string): Promise<string | undefined> {
    const pulls = await repository.list<PullRequest>(`commits/${commit}/pulls`)
    const child = pulls.find(({ merged_at, base }) => merged_at && base.ref === branch)
    if (!child) return undefined
    const text = parent.body ?? ''
    if (text.includes(pullLink(child))) return text
    return [text, ...text.includes(unaggregated) ? [] : ['', unaggregated], pullLink(child)].join(newline)
  }
}
