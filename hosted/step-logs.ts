import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import type { Logger } from '@db-lyon/flowkit'
import type { InstallLog } from '../src/publisher/log.js'
import type { Queryable } from './database.js'

/** What one step may log. A page holds the logs of every step. */
const longestLog = 200_000
const saveEvery = 1_000

/** Terminal colors, and anything that could sign in to an org. Tasks never log a token, but what Salesforce answers can hold one. PostgreSQL has no zero byte. */
const colors = /\u001b\[[\d;]*m|\0/g
const secrets = /\b00D\w{12,15}![\w.]+|(?<=\b(?:sid|access_token|refresh_token|client_secret|password)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi
/** `directory` is the folder of the release. Customers see neither it nor the folder for temporary files. */
export const redact = (text: string, directory: string) =>
  text.replace(colors, '').replace(secrets, '[hidden]').replaceAll(directory, '[hidden]').replaceAll(tmpdir(), '[hidden]')

/** Keeps what the tasks of an install log, under the step that runs. */
export class StepLogs {
  private step: string | undefined
  private lines: string[] = []
  private readonly written = new Map<string, number>()
  private saving = Promise.resolve()
  private waiting = false

  constructor(private readonly db: Queryable, private readonly installId: string, private readonly directory: string) {}

  /** flowkit passes structured fields before the message, and they are not for customers. */
  readonly logger: Logger = (() => {
    const say = (...parts: unknown[]) => this.add(parts.filter(part => typeof part === 'string').join(' '))
    const logger: Logger = { debug() {}, info: say, warn: say, error: say, child: () => logger }
    return logger
  })()

  /** The same install log, which also tells this one where the install is. What Salesforce answered to a failed step is redacted too. */
  follow(log: InstallLog): InstallLog {
    return {
      read: () => log.read(),
      append: async event => {
        if (event.type === 'step-started' || event.type === 'step-done' || event.type === 'step-failed') await this.save()
        await log.append(event.type === 'step-failed' ? { ...event, message: redact(event.message, this.directory) } : event)
        if (event.type === 'step-started') this.step = event.step
        if (event.type === 'step-done' || event.type === 'step-failed') this.step = undefined
      },
    }
  }

  private add(text: string) {
    if (this.step === undefined || !text.trim()) return
    const written = this.written.get(this.step) ?? 0
    if (written > longestLog) return
    const line = redact(text.trimEnd(), this.directory)
    this.written.set(this.step, written + line.length)
    this.lines.push(written + line.length > longestLog ? 'The rest of this log is not kept.' : line)
    if (this.waiting) return
    this.waiting = true
    void pause(saveEvery, undefined, { ref: false }).then(() => this.save())
  }

  /** A log that cannot be saved never stops an install. */
  save(): Promise<void> {
    const { step, lines } = this
    this.lines = []
    this.waiting = false
    if (step === undefined || !lines.length) return this.saving
    return this.saving = this.saving.then(async () => {
      await this.db.query('insert into step_logs (install_id, step, lines) values ($1, $2, $3)', [this.installId, step, lines.join('\n') + '\n'])
    }).catch(error => console.error(`The log of step ${step} is not saved.`, error))
  }
}

/** The log of each step, by path. */
export async function readStepLogs(db: Queryable, installId: string): Promise<Map<string, string>> {
  const { rows } = await db.query<{ step: string; lines: string }>(
    "select step, string_agg(lines, '' order by id) as lines from step_logs where install_id = $1 group by step", [installId])
  return new Map(rows.map(({ step, lines }) => [step, lines]))
}
