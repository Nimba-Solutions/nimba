import { confirmFeedback, type FeedbackDraft, type FeedbackPreview, type FeedbackReview } from '@db-lyon/flowkit/feedback'
import { z } from 'zod'
import { NimbaError } from '../errors.js'

const labels = { 'missing-tool': 'Missing tool', workaround: 'Workaround', failure: 'Failure' }

export function issue({ destination, report }: FeedbackPreview) {
  const title = '[' + labels[report.kind] + '] ' + report.title
  return { destination, payload: { title, body: report.body } }
}

const tracker = /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99})\/issues$/

export async function send(review: FeedbackReview, claim: () => Promise<FeedbackDraft>) {
  const { destination, payload } = issue(review)
  const repo = tracker.exec(destination)?.[1]
  if (!repo || review.status !== 'queued') throw new NimbaError('FEEDBACK', 'Check the tracker and report status.')
  const token = process.env.GH_TOKEN
  if (!token) throw new NimbaError('FEEDBACK_AUTH', 'Set GH_TOKEN to open an issue or use nimba feedback export.')
  const body = JSON.stringify(payload, null, 2)
  if (!await confirmFeedback(destination, body)) return { sent: false }
  const claimed = await claim()
  if (claimed.id !== review.id || claimed.status !== 'claimed' ||
      JSON.stringify(issue(claimed)) !== JSON.stringify({ destination, payload }))
    throw new NimbaError('FEEDBACK_CHANGED', 'The report changed. Review it again.')
  try {
    const response = await fetch('https://api.github.com/repos/' + repo + '/issues', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/vnd.github+json' },
      body,
    })
    if (response.status !== 201) throw new Error()
    const result = z.object({ number: z.int().positive() }).parse(await response.json())
    return { sent: true, issue: destination + '/' + result.number }
  } catch {
    throw new NimbaError('FEEDBACK_UNCONFIRMED', 'Check the tracker before preparing another report. Delivery could not be confirmed.')
  }
}
