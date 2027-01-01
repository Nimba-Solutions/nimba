import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { hide, redact } from '../services/redact.js'

const RunLog = z.object({
  command: z.string(),
  started: z.string(),
  ended: z.string(),
  versions: z.string(),
  messages: z.array(z.string()),
  error: z.string().optional(),
})
type RunLog = z.infer<typeof RunLog>

/** The most messages the log keeps. The newest ones say the most about a failure. */
const longest = 2000
export const logFile = () => join(homedir(), '.nimba', 'logs', 'last-run.json')

let current: Omit<RunLog, 'ended'> | undefined

/** Keep what this process tells the user, and write it when the process ends. The file replaces the one of the run before. */
export function startRunLog(args: string[], version: string): void {
  current = {
    command: `nimba ${shownArguments(args).join(' ')}`, started: new Date().toISOString(),
    versions: `Nimba ${version}, Node.js ${process.versions.node}, ${process.platform} ${process.arch}`, messages: [],
  }
  process.once('exit', () => {
    const { command, messages, error, ...rest } = current!
    // Only now does Nimba know every secret that the run read.
    const log: RunLog = {
      ...rest, command: redact(command), ended: new Date().toISOString(), messages: messages.map(redact), ...error !== undefined && { error: redact(error) },
    }
    try {
      const file = logFile()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      if (!lstatSync(dirname(file)).isDirectory()) return
      const draft = `${file}.${randomUUID()}.tmp`
      try {
        writeFileSync(draft, JSON.stringify(log, null, 2), { flag: 'wx', mode: 0o600 })
        renameSync(draft, file)
      } finally {
        rmSync(draft, { force: true })
      }
    } catch { /* a run does not fail because its log cannot be written */ }
  })
}

export function logMessage(message: string): void {
  if (current && current.messages.push(message) > longest) current.messages.shift()
}

export function logError(error: unknown): void {
  if (current) current.error = stackOf(error)
}

/** What the last run left behind, or undefined when there is no log. */
export function readRunLog(): RunLog | undefined {
  try {
    const file = logFile()
    if (!lstatSync(dirname(file)).isDirectory() || !lstatSync(file).isFile()) return
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return
      return RunLog.parse(JSON.parse(readFileSync(fd, 'utf8')))
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** The stack of an error, and of the errors that caused it. */
export function stackOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const code = 'code' in error && typeof error.code === 'string' ? `[${error.code}] ` : ''
  return `${code}${error.stack ?? error.message}${error.cause === undefined ? '' : `\nCaused by: ${stackOf(error.cause)}`}`
}

/** The arguments of a command, without the values of task options and service attributes. */
function shownArguments(args: string[]): string[] {
  return args.map((arg, at) => {
    const joined = /^(--option=|-o(?=.))/.exec(arg)?.[0]
    if (joined === undefined && !['-o', '--option'].includes(args[at - 1] ?? '')) {
      if (at === 0 || arg === '--option' || arg === '-o') return arg
      if (at === 1 && args[0] !== 'import' && /^[a-z-]+$/.test(arg)) return arg
      if (at === 2 && ['task', 'flow'].includes(args[0]!) && args[1] === 'run' && /^[\w.-]+$/.test(arg)) return arg
      return '[hidden]'
    }
    const [name, value] = [arg.slice(joined?.length ?? 0).split('=', 1)[0]!, arg.slice(arg.indexOf('=', joined?.length) + 1)]
    if (/password|secret|token|key/i.test(name)) hide(value)
    return `${joined ?? ''}${/^[\w.-]+$/.test(name) && arg.includes('=', joined?.length) ? name : 'option'}=[hidden]`
  })
}
