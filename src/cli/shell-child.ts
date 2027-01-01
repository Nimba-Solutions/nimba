import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { start } from 'node:repl'
import { pathToFileURL } from 'node:url'
import type { ShellAction } from '../daemon/org-actions.js'
import { Project } from '../project.js'
import { defaultPolicy, writePolicy } from '../salesforce/guards.js'
import { Org } from '../salesforce/org.js'
import { provideNimba } from '../task-files.js'
import { failure, heading, table, warn } from './terminal.js'

async function shell({ name, username, script, code, terminal }: ShellAction) {
  const project = existsSync('nimba.yml') ? await Project.load() : undefined
  const policy = { ...defaultPolicy, ...project?.config.writes }
  let allowed = false
  const org = await Org.connect(username, [writePolicy(policy, async () => allowed)])
  // Ask before handing stdin to user code or the REPL.
  if (policy[org.identity.kind] === 'confirm') {
    const answer = once(process, 'message')
    process.send!({ identity: org.identity })
    allowed = (await answer)[0] === true
    if (!allowed) warn('This session can only read the org.')
  }
  process.send!({ ready: true })
  process.channel?.unref()
  const { connection } = org
  const ready = {
    org, connection, tooling: connection.tooling, project,
    query: (soql: string, options?: { tooling?: boolean }) => org.query(soql, options),
    describe: (object: string) => connection.describe(object),
  }
  if (script !== undefined || code !== undefined) {
    provideNimba()
    Object.assign(globalThis, ready)
    await import(script !== undefined ? pathToFileURL(script).href : 'data:text/javascript,' + encodeURIComponent(code!))
    return
  }
  heading(name + ' · ' + org.identity.kind)
  const examples: [string, string][] = [
    ["await query('SELECT Id FROM Account')", 'Matching records'],
    ["await describe('Account')", 'Object metadata'],
    ['org, connection, tooling', 'The org and its jsforce connections'],
  ]
  if (project) examples.push(['project', 'The Nimba project in this folder'])
  table(examples)
  const prompt = start({ prompt: name + '> ', terminal })
  Object.assign(prompt.context, ready)
  await once(prompt, 'exit')
}

process.once('disconnect', () => process.exit(1))
process.once('message', (input: ShellAction) => {
  void shell(input).catch(error => {
    failure(error instanceof Error ? error.message : 'The shell failed.')
    process.exitCode = 1
    process.channel?.unref()
  })
})
