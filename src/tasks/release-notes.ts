import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { mergedBetween, previousRelease, versionOfTag } from '../github/changes.js'
import { block, mergeBlocks, readSections, unnoted, writeNotes, writeUnnoted, type Sections } from '../github/notes.js'
import { releaseOfTag } from '../github/releases.js'
import type { Repository } from '../github/repository.js'
import { GitHubTask } from './github-task.js'

type InstallInfo = { version_id?: string; trial_info?: string; sandbox_date?: string; production_date?: string }
type Options = InstallInfo & {
  tag: string
  last_tag?: string
  link_pr?: boolean
  publish?: boolean
  include_empty?: boolean
  default_branch?: string | null
  prefix_beta: string
  prefix_release: string
  parsers: Sections
}

export class ReleaseNotes extends GitHubTask<Options> {
  static override description = 'Write the notes of a GitHub release from the pull requests merged since the last production release.'
  static override optionsSchema: OptionSpecs = {
    tag: { type: 'string', required: true, minLength: 1, description: 'The tag of the release.' },
    last_tag: { type: 'string', description: 'The tag to start after. Defaults to the last production release before this one.' },
    link_pr: { type: 'boolean', default: false, description: 'End each line with a link to its pull request.' },
    publish: { type: 'boolean', default: false, description: 'Change the release on GitHub, and comment on each issue it closes. Without this, the notes only go to the log.' },
    include_empty: { type: 'boolean', default: false, description: 'List the pull requests that have no notes.' },
    version_id: { type: 'string', description: 'The ID of the package version, for links that install it.' },
    trial_info: { type: 'string', description: 'The ID of the Trialforce template.' },
    sandbox_date: { type: 'string', description: 'The date the version goes to sandboxes.' },
    production_date: { type: 'string', description: 'The date the version goes to production orgs.' },
    default_branch: { type: ['string', 'null'], description: "The branch that pull requests are merged into. Defaults to the repository's default branch." },
    prefix_beta: { type: 'string', required: true, description: 'How the tags of beta releases start.' },
    prefix_release: { type: 'string', required: true, description: 'How the tags of production releases start.' },
    parsers: { type: 'object', required: true, description: 'The sections of the notes, in order. Each has a title, and a kind: lines, issues or install.' },
  }

  async execute(): Promise<TaskResult> {
    const { tag, publish, include_empty, link_pr = false } = this.options
    const repository = await this.repository()
    const branch = this.options.default_branch ?? await repository.defaultBranch()
    const release = await releaseOfTag(repository, tag)
    if (!release) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no release for the tag ${tag}.`)
    const last = this.options.last_tag ?? await previousRelease(repository, tag, this.prefixes())
    const pulls = await mergedBetween(repository, { tag, last, branch })
    this.logger.info(`${pulls.length} pull requests were merged ${last ? `after ${last}` : 'before this release, which is the first'}.`)

    const { has_issues } = await repository.need<{ has_issues: boolean }>()
    const sections = readSections(this.options.parsers).map(section => section.kind === 'issues' && !has_issues ? { ...section, kind: 'lines' as const } : section)
    const { blocks, issues } = await writeNotes(repository, pulls, sections, link_pr)
    for (const { title, kind } of sections) if (kind === 'install') blocks.set(title, block(title, installLines(this.options)))
    if (include_empty) blocks.set(unnoted, writeUnnoted(pulls, sections.filter(({ kind }) => kind !== 'install').map(({ title }) => title)))
    const body = mergeBlocks(release.body ?? '', blocks)
    this.logger.info(`\n${body}`)
    if (publish) {
      await repository.patch(`releases/${release.id}`, { body })
      for (const issue of new Set(issues)) await this.comment(repository, issue)
    }
    return { success: true }
  }

  private prefixes() {
    return { beta: this.options.prefix_beta, release: this.options.prefix_release }
  }

  /** Say on an issue which release has it, once for the first beta and once for the first production release. */
  private async comment(repository: Repository, issue: number) {
    const { tag, prefix_beta } = this.options
    const start = `Included in ${tag.startsWith(prefix_beta) ? 'beta' : 'production'} release`
    const comments = await repository.list<{ body: string }>(`issues/${issue}/comments`)
    if (comments.some(({ body }) => body.startsWith(start))) return
    await repository.post(`issues/${issue}/comments`, { body: `${start} ${versionOfTag(tag, this.prefixes())}` })
  }
}

function installLines({ version_id, trial_info, sandbox_date, production_date }: InstallInfo): string[] {
  const link = (host: string) => `https://${host}.salesforce.com/packaging/installPackage.apexp?p0=${version_id}`
  const parts = [
    ...sandbox_date || production_date ? [['## Push Schedule', ...sandbox_date ? [`Sandbox orgs: ${sandbox_date}`] : [], ...production_date ? [`Production orgs: ${production_date}`] : []]] : [],
    ...version_id ? [['Sandbox & Scratch Orgs:', link('test')], ['Production & Developer Edition Orgs:', link('login')]] : [],
    ...trial_info ? [['## Trialforce Template ID', trial_info]] : [],
  ]
  return parts.flatMap((lines, index) => index ? ['', ...lines] : lines)
}
