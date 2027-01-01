import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Repository } from './repository.js'

export type PullRequest = {
  number: number; title: string; body: string | null; html_url: string
  merged_at: string | null; merge_commit_sha: string | null
  head: { ref: string }; base: { ref: string }; labels: { name: string }[]
}
const SectionSchema = z.object({ title: z.string(), kind: z.enum(['lines', 'issues', 'install']) })
export type Section = z.infer<typeof SectionSchema>
/** The settings under `project.git.release_notes.parsers`, by their order in the notes. A kind of null leaves a section out. */
const SectionsSchema = z.record(z.string(), z.union([SectionSchema, z.object({ kind: z.null() })]))
export type Sections = z.input<typeof SectionsSchema>
export type Notes = {
  /** The text of each section, by its title. Empty when there is nothing to say. */
  blocks: Map<string, string>
  /** The issues that the pull requests close. */
  issues: number[]
}

export function readSections(settings: unknown): Section[] {
  const { success, data } = SectionsSchema.safeParse(settings)
  if (!success) throw new NimbaError('INVALID_OPTIONS', 'Give each section of the release notes a title, and a kind that is lines, issues, install or null.')
  return Object.values(data).filter(section => section.kind !== null)
}

/** Write each section, except for install links, from what the pull requests say under its title. */
export async function writeNotes(repository: Repository, pulls: readonly PullRequest[], sections: readonly Section[], linked: boolean): Promise<Notes> {
  const notes: Notes = { blocks: new Map(), issues: [] }
  for (const { title, kind } of sections) {
    // An empty block holds the place of the section.
    notes.blocks.set(title, kind === 'lines' ? writeLines(title, pulls, linked, title) : '')
    if (kind !== 'issues') continue
    const issues = await closedIssues(repository, pulls, title)
    notes.issues.push(...issues.map(({ number }) => number))
    notes.blocks.set(title, block(title, issues.map(issue => `#${issue.number}: ${issue.title}${linked ? ` ${link(issue.pull)}` : ''}`)))
  }
  return notes
}

/** The lines of a pull request under `# title`, or those above its first heading. `## ` starts a group. */
function linesUnder(body: string | null, title?: string): { group?: string; text: string }[] {
  const lines: { group?: string; text: string }[] = []
  let open = title === undefined
  let group: string | undefined
  for (const text of (body ?? '').split(/\r?\n/).map(line => line.trimEnd())) {
    if (text.startsWith('# ')) {
      open = text.toUpperCase() === `# ${title?.toUpperCase()}`
      group = undefined
    } else if (text.startsWith('## ')) group = text.slice(3).trim()
    else if (open && text) lines.push({ group, text })
  }
  return lines
}

const link = ({ number, html_url }: PullRequest) => `[[PR${number}](${html_url})]`
export const pullLink = (pull: PullRequest) => `* ${pull.title} ${link(pull)}`

/** GitHub stores the text of releases and pull requests with these line ends. */
export const newline = '\r\n'
export const block = (title: string, lines: readonly string[]) => lines.length ? [`# ${title}`, '', ...lines].join(newline) : ''

/** The lines that the pull requests have under `title`, or above their first heading when there is no title. */
export function writeLines(heading: string, pulls: readonly PullRequest[], linked: boolean, title?: string): string {
  const groups = new Map<string | undefined, string[]>([[undefined, []]])
  for (const pull of pulls) {
    for (const { group, text } of linesUnder(pull.body, title)) {
      groups.set(group, [...groups.get(group) ?? [], linked ? `${text} ${link(pull)}` : text])
    }
  }
  return block(heading, [...groups].flatMap(([group, lines]) => group === undefined ? lines : ['', `## ${group}`, '', ...lines]))
}

/** The issues that the pull requests say they close, such as "Fixes #12". */
async function closedIssues(repository: Repository, pulls: readonly PullRequest[], title: string) {
  const found = pulls.flatMap(pull => linesUnder(pull.body, title).flatMap(({ text }) =>
    [...text.matchAll(/(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s\[?#(\d+)\]?/gi)].map(([, number]) => ({ number: Number(number), pull }))))
  const titles = new Map<number, string>()
  for (const { number } of found) if (!titles.has(number)) titles.set(number, (await repository.need<{ title: string }>(`issues/${number}`)).title)
  return found.sort((a, b) => a.number - b.number).map(issue => ({ ...issue, title: titles.get(issue.number)! }))
}

export const unnoted = 'Pull requests with no release notes'
/** Links to the pull requests that say nothing under any of the titles. An undefined title is the text above the first heading. */
export const writeUnnoted = (pulls: readonly PullRequest[], titles: readonly (string | undefined)[]) =>
  block(unnoted, pulls.filter(({ body }) => !titles.some(title => linesUnder(body, title).length)).map(pullLink))

/** Put new blocks in the place of those with the same title, and the rest at the end. An empty block changes nothing. */
export function mergeBlocks(existing: string, written: ReadonlyMap<string, string>): string {
  const left = new Map(written)
  const kept = existing.split(/^(?=# )/m).map(part => {
    const title = /^# (.*)/.exec(part)?.[1]?.trim() ?? ''
    const text = left.get(title)
    left.delete(title)
    return text || part.trim()
  })
  return [...kept, ...left.values()].filter(Boolean).join(newline + newline)
}
