import { existsSync } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Argument, type Command } from 'commander'
import { connect } from '../daemon/client.js'
import { NimbaError } from '../errors.js'
import { printJson } from './terminal.js'

const invalidFile = () => new NimbaError('SESSION_FILE', 'Choose a new file in an existing private directory outside the checkout.')

async function destination(file: string) {
  if (!file.trim() || /[\p{Cc}\p{Cf}]/u.test(file) || file.endsWith(sep) || file.endsWith('/')) throw invalidFile()
  if (process.platform === 'win32' && (file.replace(/^[a-z]:/i, '').includes(':') || /^[\\/]{2}/.test(file))) throw invalidFile()
  const root = await realpath(process.cwd())
  let checkout = root
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) { checkout = dir; break }
    if (dirname(dir) === dir) break
  }
  const path = resolve(file)
  const folder = await realpath(dirname(path)).catch(() => { throw invalidFile() })
  const target = join(folder, basename(path))
  for (const candidate of [path, target]) {
    const part = relative(checkout, candidate)
    if (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)) throw invalidFile()
  }
  return target
}

async function issue(mode: string, { file, minutes, maxRuns }: { file: string; minutes: string; maxRuns?: string }) {
  if (maxRuns !== undefined && (mode !== 'execute' || !/^[1-9]\d*$/.test(maxRuns) || !Number.isSafeInteger(Number(maxRuns)))) {
    throw new NimbaError('SESSION_LIMIT', 'Use a positive whole number for --max-runs with execute access.')
  }
  if (!/^[1-9]\d*$/.test(minutes) || Number(minutes) > 43200) {
    throw new NimbaError('SESSION_DURATION', 'Choose a whole number of minutes from 1 to 43200.')
  }
  const path = await destination(file)
  const handle = await open(path, 'wx', 0o600).catch(() => { throw invalidFile() })
  let saved = false
  // Issuance may take a daemon restart. Do not write through a new link or delete a replacement file.
  // Windows file IDs can exceed the precision of a JavaScript number.
  const reserved = await handle.stat({ bigint: true }).catch(async () => {
    await handle.close()
    throw invalidFile()
  })
  const stillReserved = async () => {
    const current = await lstat(path, { bigint: true }).catch(() => undefined)
    return current?.isFile() && current.dev === reserved.dev && current.ino === reserved.ino && current.nlink === 1n
  }
  try {
    const client = await connect()
    const session = await client.authority<{ id: string; token: string }>({
      kind: 'issue', mode, ttlMs: Number(minutes) * 60_000, ...maxRuns && { maxRuns: Number(maxRuns) },
    })
    try {
      if (!await stillReserved()) throw invalidFile()
      await handle.writeFile(session.token)
      await handle.sync()
      if (!await stillReserved()) throw invalidFile()
      await handle.close()
      saved = true
    } catch {
      await client.authority({ kind: 'revoke', id: session.id }).catch(() => {
        throw new NimbaError('SESSION_REVOKE', `Could not save the token or confirm revocation. The owner should run nimba session revoke ${session.id}.`)
      })
      throw invalidFile()
    }
    printJson({ id: session.id, mode, file: path })
  } finally {
    if (!saved) {
      await handle.close().catch(() => {})
      if (await stillReserved()) await unlink(path).catch(() => {})
    }
  }
}

export function sessionCommands(program: Command) {
  const group = program.command('session').description('Manage access to this project daemon. All commands return JSON.')
  const command = (name: string, help: string) => group.command(name).description(help).option('--json', 'print JSON')
  command('issue', 'Create a session and save its token privately.')
    .addArgument(new Argument('<mode>').choices(['read', 'plan', 'execute']))
    .requiredOption('--file <path>', 'new token file outside the checkout')
    .option('--max-runs <count>', 'total runs for this execute session and its descendants')
    .option('--minutes <count>', 'session lifetime in minutes, from 1 to 43200', '60')
    .action(issue)
  command('plan <flow>', 'List the steps in a flow without running it.')
    .action(async (flow: string) => printJson(await (await connect()).inspect({ kind: 'plan', flow })))
  command('preview <kind> <name>', 'Show the operation, effect and fingerprint of a task or flow. Only the owner can preview requests.')
    .option('--org <name>', 'target org')
    .action(async (kind: string, name: string, { org }: { org?: string }) => {
      const input = { kind, name, ...org !== undefined && { org } }
      printJson(await (await connect()).authority({ kind: 'preview', input }))
    })

  const queries = {
    budget: 'Show how many runs this session has left.', leases: 'List workspace reservations and active runs.',
    list: 'List sessions.', pending: 'List requests awaiting approval.',
    audit: 'Show the audit log.', whoami: 'Show the current session ID and access mode.',
  }
  for (const [kind, help] of Object.entries(queries)) {
    command(kind, help).action(async () => printJson(await (await connect()).authority({ kind })))
  }
  command('reserve <session-id>', 'Reserve this workspace for an execute session.')
    .option('--minutes <count>', 'reservation lifetime in minutes, from 1 to 1440', '60')
    .action(async (actor: string, { minutes }: { minutes: string }) => {
      if (!/^[1-9]\d*$/.test(minutes) || Number(minutes) > 1440)
        throw new NimbaError('SESSION_DURATION', 'Choose a whole number of minutes from 1 to 1440.')
      printJson(await (await connect()).authority({ kind: 'reserve', resource: 'workspace', actor, ttlMs: Number(minutes) * 60_000 }))
    })
  command('transfer <lease-id> <session-id>', 'Give an idle workspace to another execute session.')
    .action(async (id: string, actor: string) => printJson(await (await connect()).authority({ kind: 'transfer', id, actor })))
  command('release <lease-id>', 'Release an idle workspace.')
    .action(async (id: string) => printJson(await (await connect()).authority({ kind: 'release', id })))
  command('revoke <id>', 'Revoke a session.')
    .action(async (id: string) => printJson(await (await connect()).authority({ kind: 'revoke', id }) ?? { id }))
  command('decide <id>', 'Answer a pending approval request.')
    .addArgument(new Argument('<decision>').choices(['once', 'session', 'persistent', 'deny']))
    .action(async (id: string, decision: string) => printJson(await (await connect()).authority({ kind: 'decide', id, decision }) ?? { id, decision }))
}
