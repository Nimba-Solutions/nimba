import { homedir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { FeedbackError, FeedbackQueue, prepareFeedback, type FeedbackMode, type FeedbackReport } from '@db-lyon/flowkit/feedback'
import { SettingsStore } from '@db-lyon/flowkit/settings'
import { z } from 'zod'
import { NimbaError } from '../errors.js'

const directory = () => join(homedir(), '.nimba', 'feedback')
export const feedbackFields = {
  kind: z.enum(['missing-tool', 'workaround', 'failure']),
  title: z.string().min(1).max(140),
  body: z.string().min(1).max(2000),
  plugin: z.string().max(180).regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/).optional(),
}
export const reportInput = z.strictObject(feedbackFields)
const id = z.uuid()
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['preview', 'queue']), report: reportInput }),
  z.strictObject({ action: z.enum(['show', 'discard']), id }),
  z.strictObject({ action: z.literal('claim'), id, revision: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action: z.enum(['status', 'list']) }),
  z.strictObject({ action: z.literal('mode'), mode: z.enum(['off', 'defer']) }),
])
export type FeedbackCommand = z.infer<typeof command>
const envelope = z.strictObject({ kind: z.literal('feedback'), command })
export const isFeedback = (raw: unknown) => z.object({ kind: z.literal('feedback') }).safeParse(raw).success

const repository = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/)

function destination(root: string, plugin?: string) {
  if (!plugin) return 'https://github.com/Nimba-Solutions/nimba/issues'
  const { values } = new SettingsStore(join(directory(), 'routes'), root).read('user')
  const repo = repository.safeParse(Object.hasOwn(values, plugin) ? values[plugin] : undefined)
  if (!repo.success) throw new FeedbackError('No trusted issue tracker for this plugin.')
  return 'https://github.com/' + repo.data + '/issues'
}

// A report describes the workflow. Reject source, records and customer evidence before storage.
const privateData = [
  /\b(?:select|find)\b[\s\S]*?\b(?:from|returning)\b/i,
  /\b(?:sfdx|force|salesforce|visualforce|site|lightning|salesforce-sites)\.com\b|(?:[a-z\d-]+\.)+force\.com\b/i,
  /\b[a-z][\w]*__(?:c|r|mdt|e|x|b|pc)\b|\b(?=[a-z\d]*\d)[a-z\d]{15}(?:[a-z\d]{3})?\b/i,
  /\b(?:System\.debug|Database\.|USER_DEBUG|EXCEPTION_THROWN|FATAL_ERROR|Class\.\w+|trigger\s+\w+\s+on)\b/i,
  /\b(?:username|org\s*id|instanceUrl|sessionId|accessToken|authUrl|refreshToken|clientSecret|frontdoor|authorization)\s*(?:[:=]|\bis\b)/i,
  /[!][a-z\d._-]{8,}|[;=]|(?:\w+\.){2,}\w+/i,
]

function prepare(root: string, input: FeedbackReport) {
  const content = (input.title + '\n' + input.body).normalize('NFKC')
  if (privateData.some(pattern => pattern.test(content)))
    throw new FeedbackError('Describe the workflow without Salesforce data, logs, credentials or code.')
  const names = [userInfo().username, basename(root), basename(realpathSync.native(root))]
  return { destination: destination(root, input.plugin), report: prepareFeedback(input, names) }
}

function queue(root: string) {
  return new FeedbackQueue(directory(), root, input => prepare(root, input))
}

export function feedbackMode(root: string): FeedbackMode { return queue(root).mode() }
export function setFeedbackMode(root: string, mode: FeedbackMode): void { queue(root).setMode(mode) }

export function handleFeedback(root: string, raw: unknown) {
  const parsed = envelope.safeParse(raw)
  if (!parsed.success) throw new NimbaError('INVALID_FEEDBACK', 'Check the feedback fields and report ID.')
  const input = parsed.data.command
  const store = queue(root)
  try {
    switch (input.action) {
      case 'preview': return store.preview(input.report)
      case 'queue': return store.add(input.report)
      case 'show': return store.review(input.id)
      case 'claim': return store.claim(input.id, input.revision)
      case 'discard': store.discard(input.id); return { discarded: input.id }
      case 'list': return store.list()
      case 'mode': store.setMode(input.mode); return { mode: input.mode }
      case 'status': return { mode: store.mode() }
    }
  } catch (error) {
    throw new NimbaError('FEEDBACK', error instanceof FeedbackError ? error.message : 'Check the private feedback queue and try again.')
  }
}
