import type { Org, Row } from '../salesforce/org.js'
import { isComplete, report, unsent, type Outcome, type RecordWrite, type WriteReport } from '../salesforce/outcomes.js'
import { writeRecords } from '../salesforce/records.js'
import { quoteAll } from '../salesforce/soql.js'

/** One write of a load: the records it made, and the records it changed as they were before. */
type Change = Pick<RecordWrite, 'object' | 'api' | 'batchSize' | 'serial'> & { created: string[]; previous: Row[] }

/** Remembers what a load does to an org, so that it can be undone. */
export class LoadRollback {
  private readonly changes: Change[] = []

  constructor(private readonly org: Org, private readonly signal?: AbortSignal) {}

  /** Read what the records of a write hold now. Returns what to call with the outcomes of the write. */
  async before(write: RecordWrite): Promise<(outcomes: readonly Outcome[]) => void> {
    const key = write.operation === 'upsert' ? write.externalId : 'Id'
    const valueOf = (record: Row) => String(Object.entries(record).find(([field]) => field.toLowerCase() === key.toLowerCase())?.[1]).toLowerCase()
    const made = new Set(this.changes.flatMap(({ created }) => created))
    // A record that this load made is deleted, so nobody needs its earlier values.
    const changed = write.operation === 'insert' ? [] : write.records.filter(record => !made.has(String(record.Id)))
    const found = await this.read(write.object, key, changed)
    return outcomes => {
      const stateOf = new Map(write.records.map((record, index) => [valueOf(record), outcomes[index]!.state]))
      const { object, api, batchSize, serial } = write
      this.changes.push({
        object, api, batchSize, serial,
        created: outcomes.flatMap(outcome => outcome.state === 'written' && (write.operation === 'insert' || outcome.created) ? [outcome.id] : []),
        // An update with no answer may have happened. Writing the earlier values again does no harm if it did not.
        previous: found.filter(record => ['written', 'unknown'].includes(stateOf.get(valueOf(record)) ?? '')),
      })
    }
  }

  private async read(object: string, key: string, records: readonly Row[]): Promise<Row[]> {
    if (!records.length) return []
    const fields = [...new Set(['Id', key, ...records.flatMap(record => Object.keys(record))])]
    const values = records.map(record => String(record[key]))
    // An external ID can be long, and the whole query has to fit in an address.
    const size = key === 'Id' ? 200 : 25
    const found: Row[] = []
    for (let start = 0; start < values.length; start += size) {
      const rows = await this.org.query(`SELECT ${fields.join(', ')} FROM ${object} WHERE ${key} IN (${quoteAll(values.slice(start, start + size))})`)
      found.push(...rows.map(row => Object.fromEntries(fields.map(field => [field, row[field] ?? null]))))
    }
    return found
  }

  /** Undo every change, the latest first. It goes on past one that fails, and reports them all. */
  async undo(): Promise<WriteReport[]> {
    const reports: WriteReport[] = []
    const write = async (undo: RecordWrite) => {
      if (!undo.records.length) return
      const outcomes = await writeRecords(this.org, undo, this.signal).catch((error: unknown) => undo.records.map((): Outcome =>
        ({ ...unsent, state: 'unsent', error: error instanceof Error ? error.message : String(error) })))
      reports.push(report(undo, outcomes, undo.records.map(({ Id }) => String(Id))))
    }
    for (const { created, previous, ...rest } of this.changes.toReversed()) {
      await write({ ...rest, operation: 'delete', records: created.toReversed().map(Id => ({ Id })) })
      await write({ ...rest, operation: 'update', records: previous })
    }
    return reports
  }
}

/** What a rollback left behind, as one sentence. `writes` are those of the load. */
export function rollbackSummary(writes: readonly WriteReport[], undone: readonly WriteReport[]): string {
  const unanswered = writes.reduce((total, write) => total + write.unknown, 0)
  const left = isComplete(undone) ? '' : ` It did not undo ${undone.reduce((total, { refused, unknown, unsent }) => total + refused + unknown + unsent, 0)} of its changes.`
  const unsure = unanswered ? ` ${unanswered} record(s) that Salesforce gave no answer for may still be in the org.` : ''
  return left || unsure ? `The rollback finished with something left.${left}${unsure}` : 'The rollback undid everything the load wrote.'
}
