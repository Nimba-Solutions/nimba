import { NimbaError } from '../errors.js'
import { writeInBulk } from './bulk.js'
import type { Org, Row } from './org.js'
import { refused, unanswered, unsent, written, type Outcome, type RecordWrite } from './outcomes.js'

const bulkFrom = 2_000
const restBatch = 200

/**
 * Write records, and say what became of each one, in order. It throws only when a guard stops the first request.
 * After a request with no answer it stops, because the org may be out of reach.
 */
export async function writeRecords(org: Org, write: RecordWrite, signal?: AbortSignal): Promise<Outcome[]> {
  const { operation, records, api = 'smart' } = write
  if (!records.length) return []
  if (operation === 'hardDelete' && api === 'rest') throw new NimbaError('INVALID_OPTIONS', 'Only the Bulk API can hard delete.')
  const bulk = api === 'bulk' || (api === 'smart' && (records.length >= bulkFrom || operation === 'hardDelete'))
  return bulk ? writeInBulk(org, write, signal) : writeOverRest(org, write, signal)
}

async function writeOverRest(org: Org, write: RecordWrite, signal?: AbortSignal): Promise<Outcome[]> {
  const { records, batchSize = restBatch } = write
  const size = Math.min(batchSize, restBatch)
  const outcomes: Outcome[] = []
  for (let start = 0; start < records.length; start += size) {
    const chunk = records.slice(start, start + size)
    if (signal?.aborted) return [...outcomes, ...records.slice(start).map(() => unsent)]
    try {
      const results = await send(org, write, chunk)
      if (results.length !== chunk.length) throw new Error(`Salesforce answered for ${results.length} of ${chunk.length} records`)
      outcomes.push(...results.map((result): Outcome => result.success ? written(result) : refused(result.errors)))
    } catch (error) {
      if (error instanceof NimbaError && !outcomes.length) throw error
      // An error code means Salesforce answered, and refused the whole request.
      const answered = error instanceof Error && 'errorCode' in error
      const outcome = answered ? refused([{ errorCode: String(error.errorCode), message: error.message }]) : unanswered(error, 'The request')
      return [...outcomes, ...chunk.map(() => outcome), ...records.slice(start + size).map(() => unsent)]
    }
  }
  return outcomes
}

function send({ connection }: Org, write: RecordWrite, records: readonly Row[]) {
  const target = connection.sobject(write.object)
  if (write.operation === 'insert') return target.create([...records])
  if (write.operation === 'upsert') return target.upsert([...records], write.externalId)
  if (write.operation === 'update') return target.update(records.map(record => ({ ...record, Id: String(record.Id) })))
  return target.destroy(records.map(record => String(record.Id)))
}
