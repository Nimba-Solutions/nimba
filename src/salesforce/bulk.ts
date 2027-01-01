import { NimbaError } from '../errors.js'
import { beginJob } from './jobs.js'
import type { Org, Row } from './org.js'
import { refused, unanswered, unsent, written, type Outcome, type RecordWrite } from './outcomes.js'
import { poll } from './poll.js'

type Batch = { id: string; state: 'Queued' | 'InProgress' | 'Completed' | 'Failed' | 'Not Processed'; stateMessage?: string | null }
type Result = { success: boolean; id: string | null; created?: boolean; errors: { statusCode: string; message: string }[] }

/** Salesforce refuses a batch over 10 MB. */
const maxBatchBytes = 9_000_000

/**
 * Write records in one Bulk API job. It uses the first version of the API, because only that one
 * answers in the order of the records it was sent, which is how a caller learns each record's ID.
 */
export async function writeInBulk(org: Org, write: RecordWrite, signal?: AbortSignal): Promise<Outcome[]> {
  const { object, operation, records, batchSize = 10_000, serial = false } = write
  const { connection } = org
  const url = `${connection.instanceUrl}/services/async/${connection.version}/job`
  const send = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => connection.request<T>({
    method, url: url + path, ...body !== undefined && { body: JSON.stringify(body) },
    headers: { 'content-type': 'application/json', 'X-SFDC-Session': connection.accessToken ?? '' },
  })
  const record = await beginJob(org, 'bulk', records.length)
  let job: { id: string }
  try {
    job = await send('POST', '', {
      object, operation, ...write.operation === 'upsert' && { externalIdFieldName: write.externalId },
      contentType: 'JSON', concurrencyMode: serial ? 'Serial' : 'Parallel',
    })
  } catch (error) {
    if (error instanceof NimbaError) throw error
    return records.map(() => ({ state: 'unsent', error: `Salesforce did not start a bulk job: ${error instanceof Error ? error.message : error}` }))
  }
  await record?.accepted(job.id)
  const chunks = split(records, batchSize)
  const sent: { id?: string; error?: unknown }[] = []
  for (const chunk of chunks) {
    try {
      sent.push(await send<Batch>('POST', `/${job.id}/batch`, chunk))
    } catch (error) {
      sent.push({ error })
      break
    }
  }
  let batches: Map<string, Batch>
  try {
    await send('POST', `/${job.id}`, { state: 'Closed' })
    batches = await poll(async () => {
      const { batchInfo } = await send<{ batchInfo: Batch[] }>('GET', `/${job.id}/batch`)
      if (batchInfo.some(({ state }) => state === 'Queued' || state === 'InProgress')) return undefined
      return new Map(batchInfo.map(batch => [batch.id, batch]))
    }, signal)
  } catch (error) {
    return chunks.flatMap((chunk, index) => chunk.map(() => sent[index] ? unanswered(error, `Bulk job ${job.id}`) : unsent))
  }

  async function outcomes(chunk: Row[], index: number): Promise<Outcome[]> {
    const request = sent[index]
    if (!request) return chunk.map(() => unsent)
    const batch = request.id === undefined ? undefined : batches.get(request.id)
    if (!batch) return chunk.map(() => unanswered(request.error, `Bulk job ${job.id}`))
    if (batch.state === 'Not Processed') return chunk.map(() => unsent)
    if (batch.state === 'Failed') return chunk.map(() => unanswered(batch.stateMessage, `Batch ${batch.id}`))
    try {
      const results = await send<Result[]>('GET', `/${job.id}/batch/${batch.id}/result`)
      return chunk.map((_, row) => {
        const result = results[row]
        if (!result) return unanswered('it has no result', `Batch ${batch.id}`)
        return result.success && result.id ? written({ id: result.id, created: result.created }) : refused(result.errors)
      })
    } catch (error) {
      return chunk.map(() => unanswered(error, `Batch ${batch.id}`))
    }
  }
  const settled: Outcome[] = []
  for (const [index, chunk] of chunks.entries()) settled.push(...await outcomes(chunk, index))
  if (!settled.some(item => item.state === 'unknown')) await record?.finish(settled.every(item => item.state === 'written'))
  return settled
}

function split(records: readonly Row[], batchSize: number): Row[][] {
  const chunks: Row[][] = []
  let bytes = Infinity
  for (const record of records) {
    const size = Buffer.byteLength(JSON.stringify(record)) + 1
    if (bytes + size > maxBatchBytes || chunks.at(-1)!.length >= batchSize) {
      chunks.push([])
      bytes = 0
    }
    chunks.at(-1)!.push(record)
    bytes += size
  }
  return chunks
}
