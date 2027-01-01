import type { Logger } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { Row } from './org.js'

export type DataApi = 'rest' | 'bulk' | 'smart'
/** An upsert updates the record that has the same value in the `externalId` field. Every record needs a value in it. */
export type WriteOperation = { operation: 'insert' | 'update' | 'delete' | 'hardDelete' } | { operation: 'upsert'; externalId: string }
export type RecordWrite = WriteOperation & {
  object: string
  /** For an update, each has its Id. For a delete, only that. */
  records: readonly Row[]
  /** `smart`, the default, uses REST below 2,000 records and the Bulk API from there. */
  api?: DataApi
  batchSize?: number
  /** Whether the Bulk API runs one batch at a time. */
  serial?: boolean
}

/** What became of one record. `created` tells the records that an upsert made from those it changed. `unknown` means Salesforce may have written it, but its answer never came. */
export type Outcome = { state: 'written'; id: string; created?: boolean } | { state: 'refused' | 'unknown' | 'unsent'; error: string }

export const written = ({ id, created }: { id: string; created?: boolean }): Outcome => ({ state: 'written', id, ...created !== undefined && { created } })
export const unsent: Outcome = { state: 'unsent', error: 'It was not sent.' }
export const refused = (errors: readonly { statusCode?: string; errorCode?: string; message: string }[]): Outcome =>
  ({ state: 'refused', error: errors.map(({ statusCode, errorCode, message }) => `${statusCode ?? errorCode}: ${message}`).join(' ') || 'Salesforce gave no reason.' })
export const unanswered = (error: unknown, what: string): Outcome =>
  ({ state: 'unknown', error: `${what} did not finish: ${error instanceof Error ? error.message : String(error)}.` })

/** A record that was not written, or may not have been. */
export type Failure = { record: string; state: Exclude<Outcome['state'], 'written'>; error: string }
export type WriteReport = {
  object: string; operation: string; written: string[]; refused: number; unknown: number; unsent: number; errors: string[]
  /** Each record behind the counts, when the caller has names for its records. */
  failures?: Failure[]
}

/** Count the outcomes. Nothing is left out except repeats of the same error. `names` says what to call each record, in order. */
export function report({ object, operation }: Pick<RecordWrite, 'object' | 'operation'>, outcomes: readonly Outcome[], names?: readonly string[]): WriteReport {
  const count = (state: Outcome['state']) => outcomes.filter(outcome => outcome.state === state).length
  const failures = names && outcomes.flatMap((outcome, index): Failure[] => outcome.state === 'written' ? [] : [{ record: names[index]!, state: outcome.state, error: outcome.error }])
  return {
    object, operation, refused: count('refused'), unknown: count('unknown'), unsent: count('unsent'),
    written: outcomes.flatMap(outcome => outcome.state === 'written' ? [outcome.id] : []),
    errors: [...new Set(outcomes.flatMap(outcome => outcome.state === 'written' ? [] : [outcome.error]))],
    ...failures?.length && { failures },
  }
}

/** Log every record that was not written, one line for each reason. A caller that goes on past such records must use this. */
export function logFailures({ object, operation, failures = [] }: WriteReport, logger: Logger): void {
  for (const [error, failed] of Map.groupBy(failures, failure => failure.error)) {
    logger.warn(`${operation} did not finish for ${failed.length} ${object} record(s): ${failed.map(({ record }) => record).join(', ')}. ${error}`)
  }
}

export const isComplete = (writes: readonly WriteReport[]) => writes.every(write => write.refused + write.unknown + write.unsent === 0)

/** Whether Salesforce answered for every record, even if it refused some. */
export const isAnswered = (writes: readonly WriteReport[]) => writes.every(write => write.unknown + write.unsent === 0)

/** The error for writes that did not all succeed. It logs the ID of every record that was written, so a person can find them. */
export function incomplete(writes: readonly WriteReport[], logger: Logger): NimbaError {
  for (const { object, operation, written } of writes) {
    if (written.length) logger.warn(`${operation} finished for ${written.length} ${object} record(s): ${written.join(', ')}`)
  }
  const failed = writes.filter(write => !isComplete([write])).map(({ object, operation, written, refused, unknown, unsent, errors }) => {
    const counts = [[refused, 'refused'], [unknown, 'with no answer'], [unsent, 'not sent']].flatMap(([count, what]) => count ? [`${count} ${what}`] : [])
    return `${operation} of ${object}: ${written.length} written, ${counts.join(', ')}. ${errors.slice(0, 10).join(' ')}`
  })
  return new NimbaError('PARTIAL_WRITE', failed.join('\n'))
}
