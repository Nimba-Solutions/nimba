import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { chosenRepository } from '../github/checkout.js'
import { latestRelease, type PublishedRelease } from '../github/releases.js'
import { GitHubTask } from './github-task.js'

export class PullRequests extends GitHubTask<object> {
  static override description = 'List the open pull requests of the repository.'

  async execute(): Promise<TaskResult> {
    const pulls = await (await this.repository()).list<{ number: number; title: string }>('pulls?state=open')
    for (const { number, title } of pulls) this.logger.info(`#${number}: ${title}`)
    if (!pulls.length) this.logger.info('No pull request is open.')
    return { success: true }
  }
}

type ReportOptions = {
  date_start?: string
  date_end?: string
  include_beta?: boolean
  print?: boolean
  push_prefix_sandbox: string
  push_prefix_production: string
}
type ReportedRelease = {
  url: string; name: string; tag: string; beta: boolean; time_created: string
  time_push_sandbox: string | null; time_push_production: string | null
}
const day = '^\\d{4}-\\d{2}-\\d{2}$'

export class ReleaseReport extends GitHubTask<ReportOptions> {
  static override description = 'List the GitHub releases, with the dates of their push upgrades from their notes.'
  static override optionsSchema: OptionSpecs = {
    date_start: { type: 'string', pattern: day, description: 'Leave out the releases created before this day, written as YYYY-MM-DD.' },
    date_end: { type: 'string', pattern: day, description: 'Leave out the releases created after the start of this day, written as YYYY-MM-DD.' },
    include_beta: { type: 'boolean', default: false, description: 'List beta releases too.' },
    print: { type: 'boolean', default: false, description: 'Write the list to the log.' },
    push_prefix_sandbox: { type: 'string', required: true, minLength: 1, description: 'How the line of the notes starts that has the date for sandboxes.' },
    push_prefix_production: { type: 'string', required: true, minLength: 1, description: 'How the line of the notes starts that has the date for production orgs.' },
  }
  static override outputs = { releases: { type: 'array' as const, description: 'The releases, newest first.' } }

  async execute(): Promise<TaskResult> {
    const { date_start, date_end, include_beta, print, push_prefix_sandbox, push_prefix_production } = this.options
    const [from, to] = [date_start ? dayStart(date_start) : -Infinity, date_end ? dayStart(date_end) : Infinity]
    const releases = (await (await this.repository()).list<PublishedRelease>('releases')).filter(({ draft, prerelease, created_at }) => {
      const created = Date.parse(created_at)
      return !draft && (include_beta || !prerelease) && created >= from && created <= to
    }).map((release): ReportedRelease => ({
      url: release.html_url, name: release.name, tag: release.tag_name, beta: release.prerelease, time_created: release.created_at,
      time_push_sandbox: this.pushDate(release, push_prefix_sandbox), time_push_production: this.pushDate(release, push_prefix_production),
    }))
    if (print) this.logger.info(JSON.stringify(releases, null, 4))
    return { success: true, data: { releases } }
  }

  /** The date on the last line of the notes that starts with `prefix`. */
  private pushDate({ body, html_url }: PublishedRelease, prefix: string): string | null {
    let date: string | null = null
    for (const line of (body ?? '').split(/\r?\n/).filter(line => line.startsWith(prefix))) {
      const found = /^\s*(\d{4}-\d{2}-\d{2})/.exec(line.slice(prefix.length))?.[1]
      if (found) date = found
      else this.logger.warn(`${html_url} has a line without a date: "${line}". Write the date as YYYY-MM-DD.`)
    }
    return date
  }
}

function dayStart(text: string): number {
  const time = Date.parse(`${text}T00:00:00Z`)
  if (Number.isNaN(time)) throw new NimbaError('INVALID_OPTIONS', `${text} is not a day.`)
  return time
}

const file = 'github_release_notes.html'
const Repositories = z.array(z.object({ owner: z.string().min(1), repo: z.string().min(1) }))

export class GatherReleaseNotes extends GitHubTask<{ repos: z.infer<typeof Repositories> }> {
  static override description = `Write the notes of the latest release of several repositories to ${file}.`
  static override optionsSchema: OptionSpecs = {
    repos: { type: 'array', required: true, description: 'The repositories, each with an owner and a repo. They are on the same GitHub server as this project.' },
  }

  async execute(): Promise<TaskResult> {
    const { success, data: repos } = Repositories.safeParse(this.options.repos)
    if (!success) throw new NimbaError('INVALID_OPTIONS', 'Give each of the repos an owner and a repo.')
    const { origin } = new URL((await this.repository()).url)
    const [contents, notes]: [string[], string[]] = [[], []]
    for (const { owner, repo } of repos) {
      const repository = chosenRepository(`${origin}/${owner}/${repo}`)
      const release = await latestRelease(repository)
      if (!release) throw new NimbaError('RELEASE_NOT_FOUND', `${repository.url} has no release.`)
      const name = escapeHtml(repo)
      contents.push(`<li><a href="#${name}">${name}</a></li>`)
      notes.push(`<h1 id="${name}">${name}</h1><hr>${release.body ? await repository.render(release.body) : ''}<hr>`)
    }
    await writeFile(join(this.ctx.projectDir, file), '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Release Notes</title></head>'
      + `<body><h1>Table of Contents</h1><ul>${contents.join('')}</ul><br><hr>${notes.join('\n')}</body></html>\n`)
    this.logger.info(`Wrote the notes of ${repos.length} release(s) to ${file}.`)
    return { success: true }
  }
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, character => `&#${character.charCodeAt(0)};`)
