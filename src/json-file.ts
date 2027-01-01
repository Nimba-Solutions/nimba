import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { lock } from 'proper-lockfile'
import type { z } from 'zod'

/** A JSON file in the user's Nimba folder that several processes read and change. */
export class JsonFile<Schema extends z.ZodType> {
  constructor(private readonly path: string, private readonly schema: Schema) {}

  read(): z.infer<Schema> {
    return this.schema.parse(existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {})
  }

  update(change: (content: z.infer<Schema>) => void): Promise<void> {
    return this.locked(this.path, async () => {
      const content = this.read()
      change(content)
      const draft = `${this.path}.${randomUUID()}.tmp`
      writeFileSync(draft, JSON.stringify(content, null, 2), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(draft, this.path)
    })
  }

  /** Hold `name` while `work` runs, so no other process works on the same thing. The file itself stays free. */
  exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
    return this.locked(`${this.path}.${name}`, work)
  }

  /** The lock of a process that died goes stale after ten seconds. A live one is waited for, for up to 20 minutes. */
  private async locked<T>(path: string, work: () => Promise<T>): Promise<T> {
    mkdirSync(dirname(path), { recursive: true })
    const release = await lock(path, { realpath: false, stale: 10_000, retries: { retries: 4800, factor: 1, minTimeout: 250, maxTimeout: 250 } })
    try {
      return await work()
    } finally {
      await release()
    }
  }
}
