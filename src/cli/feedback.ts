import type { Command } from 'commander'
import type { FeedbackDraft, FeedbackPreview, FeedbackReview } from '@db-lyon/flowkit/feedback'
import { z } from 'zod'
import { connect } from '../daemon/client.js'
import { NimbaError } from '../errors.js'
import { reportInput, type FeedbackCommand } from '../feedback/index.js'
import { issue, send } from '../feedback/delivery.js'
import { printJson } from './terminal.js'

async function request<T>(command: FeedbackCommand) {
  return (await connect()).inspect<T>({ kind: 'feedback', command })
}

export function feedbackCommands(program: Command) {
  const group = program.command('feedback').description('Review local drafts and send selected reports to GitHub.')
  group.command('mode [mode]').description('Choose off or defer for this checkout. Omit the mode to check it.')
    .action(async (value?: string) => {
      const mode = z.enum(['off', 'defer']).optional().safeParse(value)
      if (!mode.success) throw new NimbaError('FEEDBACK_MODE', 'Choose off or defer.')
      printJson(await request(mode.data ? { action: 'mode', mode: mode.data } : { action: 'status' }))
    })
  for (const action of ['preview', 'queue'] as const) {
    group.command(action + ' <kind>').description((action === 'preview' ? 'Preview' : 'Save locally') +
      ' a missing-tool, workaround or failure report. Use public text only.')
      .requiredOption('--title <title>', 'short summary')
      .requiredOption('--body <body>', 'description without customer data, code or logs')
      .option('--plugin <name>', 'use a trusted plugin tracker')
      .action(async (kind: string, options: Record<string, string>) => {
        const parsed = reportInput.safeParse({ ...options, kind })
        if (!parsed.success) throw new NimbaError('INVALID_FEEDBACK', 'Check the report kind, length and plugin name.')
        const report = parsed.data
        if (action === 'preview') printJson(issue(await request<FeedbackPreview>({ action, report })))
        else printJson(await request<FeedbackDraft>({ action, report }))
      })
  }
  group.command('list').description('List local report IDs and delivery status.')
    .action(async () => printJson(await request({ action: 'list' })))
  group.command('export <id>').description('Print the destination and issue JSON without sending.')
    .action(async (id: string) => printJson(issue(await request<FeedbackReview>({ action: 'show', id }))))
  group.command('discard <id>').description('Delete a local report.')
    .action(async (id: string) => printJson(await request({ action: 'discard', id })))
  group.command('send <id>').description('Review the issue in a terminal and confirm before posting.')
    .action(async (id: string) => {
      const review = await request<FeedbackReview>({ action: 'show', id })
      printJson(await send(review, () => request<FeedbackDraft>({ action: 'claim', id, revision: review.revision })))
    })
}
