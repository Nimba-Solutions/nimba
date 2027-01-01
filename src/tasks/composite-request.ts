import { randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { injectNamespace, usesOf } from '../metadata/namespace.js'
import { listOption, toList, type List } from '../options.js'
import { runningUserId } from '../salesforce/running-user.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = { data_files: List; managed?: boolean; namespaced?: boolean; namespace_inject?: string | null; randomize_username?: boolean }
type Subrequest = { referenceId: string; httpStatusCode: number; body: unknown }
/** What became of one part of a request. `id` is the record it wrote. */
type Part = { file: string; referenceId: string; success: boolean; id?: string }

const Request = z.looseObject({ allOrNone: z.boolean().optional(), compositeRequest: z.array(z.unknown()) })
const rolledBack = 'The transaction was rolled back since another operation in the same transaction failed.'

export class CompositeApi extends OrgTask<Options> {
  static override description = 'Send requests to the Composite REST API from JSON files.'
  static override optionsSchema: OptionSpecs = {
    data_files: listOption('JSON files that each hold the body of one composite request. They are sent in this order.', true),
    namespace_inject: { type: ['string', 'null'], description: 'The namespace that replaces tokens such as %%%NAMESPACE%%% in the files.' },
    managed: { type: 'boolean', description: 'Fill the tokens with the namespace. Defaults to whether the org has the package of namespace_inject.' },
    namespaced: { type: 'boolean', description: 'Fill the %%%NAMESPACED_ORG%%% tokens. Defaults to whether the org has the namespace of namespace_inject.' },
    randomize_username: { type: 'boolean', default: false, description: 'End each Username in random letters, because a username can exist only once in all of Salesforce.' },
  }
  static override outputs = { parts: { type: 'array' as const, description: 'For each part of each request, its file, referenceId and success, and the ID of the record it wrote.' } }
  static installable: Installable = { files: async ({ data_files }) => toList(data_files as List), repeatable: false }

  async execute(): Promise<TaskResult> {
    const bodies = await this.bodies()
    const parts: Part[] = []
    for (const { file, body, allOrNone } of bodies) {
      this.logger.info(`Sending ${file}.`)
      let answers: Subrequest[]
      try {
        const { compositeResponse } = await this.org.connection.request<{ compositeResponse: Subrequest[] }>({
          method: 'POST', url: '/composite', headers: { 'content-type': 'application/json' }, body,
        })
        answers = compositeResponse
      } catch (error) {
        if (error instanceof NimbaError && !parts.length) throw error
        const answered = error instanceof NimbaError || error instanceof Error && 'errorCode' in error
        const message = error instanceof Error ? error.message : String(error)
        return this.failed(parts, new NimbaError(answered ? 'REQUEST_REFUSED' : 'NO_ANSWER',
          answered ? `${file}: ${message}` : `${file}: Salesforce did not answer, so it may have made the changes. ${message}`, { cause: error }))
      }
      for (const { referenceId, httpStatusCode: status, body: answer } of answers) {
        const success = status >= 200 && status < 300
        const id = success && typeof answer === 'object' && answer !== null && 'id' in answer ? String(answer.id) : undefined
        parts.push({ file, referenceId, success, ...id && { id } })
        if (success) this.logger.info(`${referenceId}: done.${id ? ` ${id}` : ''}`)
        else this.logger.warn(`${referenceId}: ${messagesOf(answer).join(' ') || `HTTP ${status}`}`)
      }
      const failures = answers.filter(({ httpStatusCode: status }) => status < 200 || status >= 300)
      if (allOrNone && failures.length) {
        const reasons = failures.flatMap(({ referenceId, body: answer }) => messagesOf(answer).filter(message => message !== rolledBack).map(message => `${referenceId}: ${message}`))
        return this.failed(parts, new NimbaError('REQUEST_REFUSED', `${file}: Salesforce made none of the changes.\n${reasons.join('\n')}`))
      }
    }
    return { success: true, data: { parts } }
  }

  /** The request in each file. All of them are read before the first is sent. */
  private async bodies(): Promise<{ file: string; body: string; allOrNone: boolean }[]> {
    const { data_files, namespace_inject, managed, namespaced, randomize_username } = this.options
    const inject = injectNamespace(await usesOf(this.org, { namespace_inject, managed, namespaced_org: namespaced }))
    const texts = await Promise.all(toList(data_files).map(async file => ({ file, text: await readFile(resolve(this.ctx.projectDir, file), 'utf8') })))
    const user = texts.some(({ text }) => text.includes('%%%USERID%%%')) ? await runningUserId(this.org) : ''
    return texts.map(({ file, text }) => {
      const filled = inject('', text.replaceAll('%%%USERID%%%', user)).content
      const body = randomize_username ? filled.replace(/("Username"\s*:\s*"[^"@]+@(?:[\w-]+\.)+)[\w-]+/g, (_, start: string) => start + randomLetters()) : filled
      return { file, body, allOrNone: this.parse(file, body).allOrNone ?? false }
    })
  }

  private parse(file: string, body: string) {
    try {
      return Request.parse(JSON.parse(body))
    } catch (error) {
      throw new NimbaError('INVALID_REQUEST', `${file} does not hold a composite request. ${error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message}`, { cause: error })
    }
  }

  private failed(parts: Part[], error: NimbaError): TaskResult {
    return { success: false, data: { parts }, error }
  }
}

const messagesOf = (body: unknown): string[] => [body].flat().flatMap(item => typeof item === 'object' && item !== null && 'message' in item ? [String(item.message)] : [])
const randomLetters = () => Array.from({ length: 4 }, () => String.fromCharCode(97 + randomInt(26))).join('')
