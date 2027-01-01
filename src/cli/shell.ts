import { once } from 'node:events'
import { resolve } from 'node:path'
import { invoke } from '../daemon/client.js'
import type { DaemonOrgs, Project } from '../daemon/sdk.js'
import { orgUsername } from './org-output.js'
import { runOptions } from './terminal.js'

type Shell = { orgs: DaemonOrgs; project?: Project; script?: string; code?: string }

/** Keep the terminal on this side of the daemon, including the initial write confirmation. */
export async function openShell(name: string, { orgs, project, script, code }: Shell): Promise<void> {
  const username = await orgUsername(project, orgs, name)
  const terminal = !!(process.stdin.isTTY && process.stdout.isTTY && script === undefined && code === undefined)
  const raw = process.stdin.isRaw
  let finish: (() => void) | undefined
  function shellInput(): Promise<Buffer | null> {
    if (terminal && !process.stdin.isRaw) process.stdin.setRawMode(true)
    if (process.stdin.readableEnded || process.stdin.destroyed) return Promise.resolve(null)
    return new Promise(accept => {
      function receive(chunk: Buffer | null) {
        process.stdin.pause()
        process.stdin.off('data', receive).off('end', end).off('close', end)
        finish = undefined
        accept(chunk)
      }
      const end = () => receive(null)
      finish = end
      process.stdin.once('data', receive).once('end', end).once('close', end).resume()
    })
  }
  try {
    await invoke(process.cwd(), { kind: 'shell', username, name, script: script === undefined ? undefined : resolve(script), code, terminal }, {
      ...runOptions(undefined), shellInput,
      async shellOutput(channel, data) {
        const stream = channel === 'stdout' ? process.stdout : process.stderr
        if (!stream.write(data)) await once(stream, 'drain')
      },
    })
  } finally {
    finish?.()
    if (terminal && process.stdin.isRaw !== raw) process.stdin.setRawMode(raw)
  }
}
