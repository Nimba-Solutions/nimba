import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { createTag, needTag, readTag } from '../github/releases.js'
import { GitHubTask } from './github-task.js'

export class CloneTag extends GitHubTask<{ src_tag: string; tag: string }> {
  static override description = 'Give the commit of a GitHub tag a second tag.'
  static override optionsSchema: OptionSpecs = {
    src_tag: { type: 'string', required: true, minLength: 1, description: 'The tag to copy, such as beta/1.0-Beta_2.' },
    tag: { type: 'string', required: true, minLength: 1, description: 'The new tag, such as release/1.0.' },
  }

  async execute(): Promise<TaskResult> {
    const { src_tag, tag } = this.options
    const repository = await this.repository()
    const { commit } = await needTag(repository, src_tag)
    const existing = await readTag(repository, tag)
    if (existing && existing.commit !== commit) throw new NimbaError('TAG_EXISTS', `The tag ${tag} of ${repository.url} already marks another commit.`)
    if (!existing) await createTag(repository, { tag, message: `Cloned from ${src_tag}`, commit }, this.ctx.signal)
    this.logger.info(existing ? `${tag} marks the commit of ${src_tag} already.` : `Created the tag ${tag} from ${src_tag}.`)
    return { success: true }
  }
}
