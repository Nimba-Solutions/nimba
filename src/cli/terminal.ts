import { text } from 'node:stream/consumers'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import type { Logger } from '@db-lyon/flowkit'
import type { RunOptions } from '../project.js'
import { redact } from '../services/redact.js'
import { logMessage } from './run-log.js'
import { paint, type Tone } from './run-style.js'

export const print = (line = '') => { process.stdout.write(line + '\n') }
export const printJson = (value: unknown) => print(JSON.stringify(value, null, 2))
const clean = (line: string) => redact(stripVTControlCharacters(line))
export const heading = (line: string) => print(paint('title', clean(line), process.stdout))
export const success = (line: string) => print(paint('ok', '✓ ', process.stdout) + clean(line))

function diagnostic(tone: Tone, mark: string, message: string) {
  const line = clean(message).trimEnd()
  logMessage(line)
  process.stderr.write(paint(tone, mark) + line.replaceAll('\n', '\n  ') + '\n')
}

export const note = (line: string) => diagnostic('active', '› ', line)
export const warn = (line: string) => diagnostic('warn', '! ', line)
export const failure = (line: string) => diagnostic('fail', '× ', line)

export const table = (rows: [string, (string | null)?][]) => {
  const entries = rows.map(([name, text]) => ({ name: clean(name), text: clean(text ?? '') }))
  const width = Math.max(0, ...entries.map(({ name }) => name.length))
  const columns = process.stdout.columns || 96
  const stacked = width + 28 > columns || width > columns * 0.4
  const indent = ' '.repeat(stacked ? 2 : width + 2)
  for (const { name, text } of entries) {
    const label = paint('active', name, process.stdout)
    const lines = text.split(/\r?\n/).flatMap(line => wrap(line, columns - indent.length))
    if (!text) print(label)
    else print(label + (stacked ? '\n  ' : indent.slice(name.length)) + lines.join('\n' + indent))
  }
}

function wrap(line: string, width: number) {
  const lines: string[] = []
  while (line.length > width && width > 0) {
    const space = line.lastIndexOf(' ', width)
    if (space <= 0) break
    lines.push(line.slice(0, space))
    line = line.slice(space + 1)
  }
  return [...lines, line]
}

let debugging = false
/** From now on, show debug messages, and the stack of an error that ends the command. */
export const startDebugging = () => { debugging = true }
export const isDebugging = () => debugging

/** Prints messages to stderr. flowkit passes structured fields before the message, which only a log file needs. */
export const logger: Logger = {
  debug: (...parts) => { if (debugging) say(note, parts) },
  info: (...parts) => say(note, parts),
  warn: (...parts) => say(warn, parts),
  error: (...parts) => say(failure, parts),
  child: () => logger,
}

function say(write: (line: string) => void, parts: unknown[]) {
  const text = parts.filter(part => typeof part === 'string').join(' ')
  if (text) write(text)
}

/** Ask on the terminal. What the user types shows unless `secret` is set. */
export async function ask(question: string, { secret = false } = {}): Promise<string> {
  if (secret) note(question)
  const output = secret ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stderr
  const terminal = createInterface({ input: process.stdin, output, terminal: secret || undefined })
  try {
    return (await terminal.question(secret ? '' : question)).trim()
  } finally {
    terminal.close()
  }
}

/** Read a secret from a pipe, or from the terminal without showing it. */
export const readSecretText = async (name: string) =>
  process.stdin.isTTY ? ask(`${name} (what you type is not shown):`, { secret: true }) : (await text(process.stdin)).trim()

export const confirm: NonNullable<RunOptions['confirm']> = async org =>
  process.stdin.isTTY && (await ask(`Allow changes to the ${org.kind} org ${org.username}? [y/N] `)).toLowerCase() === 'y'

/** How a command runs work: it asks on the terminal unless `prompt` is false, and Ctrl+C stops it. */
export function runOptions(org: string | undefined, { prompt = true } = {}): RunOptions {
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  return { org, observe: true, confirm: prompt ? confirm : async () => false, logger, signal: stop.signal }
}
