import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { NimbaError } from '../errors.js'
import { enforce } from '../policy.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import type { NimbaContext } from './task.js'

/** A program that the user installs. */
export type Tool = { command: string; install: string }
/** Other users of the computer can see `args`, so a secret goes in `env`. */
type Run = { args: readonly string[]; env?: Record<string, string> }

/** The .cmd files that Windows would start for a command. */
async function shimsOf(command: string): Promise<{ folder: string; content: string }[]> {
  const found = await Promise.all((process.env.PATH ?? '').split(delimiter).map(async folder =>
    ({ folder, content: await readFile(join(folder, `${command}.cmd`), 'utf8').catch(() => undefined) })))
  return found.filter((shim): shim is { folder: string; content: string } => shim.content !== undefined)
}

/** The original Windows launcher reports failure after an update. cmd searches the current folder before PATH. */
export function salesforceCliCommand(): string {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return 'sf'
  const updated = join(process.env.LOCALAPPDATA, 'sf', 'client', 'bin', 'sf.cmd')
  return existsSync(updated) ? updated : 'sf'
}

/**
 * What to start for a command. npm installs a tool on Windows as a .cmd file, which starts only through a shell.
 * A shell would read the arguments in its own way and outlive a cancelled run, so this starts the script that the file names.
 */
async function startOf(command: string): Promise<[file: string, ...args: string[]]> {
  enforce('scripts')
  if (process.platform !== 'win32' || command.endsWith('.cmd')) return [command]
  for (const { folder, content } of await shimsOf(command)) {
    const script = /"%~?dp0%?\\([^"]+\.[cm]?js)"/.exec(content)?.[1]
    if (script) return [process.execPath, join(folder, script)]
  }
  return [command]
}

/** Run a tool in the project's folder, and log what it prints. Returns its exit code, and the end of what it printed. */
export async function runTool(tool: Tool, { args, env }: Run, { projectDir, logger, signal }: NimbaContext): Promise<{ code: number | null; output: string }> {
  throwIfCancelled(signal)
  const lines: string[] = []
  const [file, ...before] = await startOf(tool.command)
  // Python on Windows would otherwise read and write files in the computer's own encoding.
  const child = spawn(file, [...before, ...args], { cwd: projectDir, env: { ...process.env, PYTHONUTF8: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal })
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      logger?.info(line)
      lines.push(line)
      if (lines.length > 20) lines.shift()
    })
  }
  return { code: await exitOf(child, tool, signal), output: lines.join('\n') }
}

/**
 * Run a tool that talks to the user in this terminal. Returns what it wrote to standard output, which the user does not see.
 * On Windows a shell may read `args`, so they can hold no space, quote or other character that means something to a shell.
 */
export async function runInTerminal(tool: Tool, { args, env: added }: Run, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const unsafe = args.find(arg => !/^[\w./:-]+$/.test(arg))
  if (unsafe !== undefined) throw new NimbaError('INVALID_OPTIONS', `Nimba cannot give "${unsafe}" to ${tool.command}.`)
  const [file, ...before] = await startOf(tool.command)
  const env = { ...process.env, ...added }
  // The installer of a tool can leave a .cmd file that names no script, and only a shell starts that.
  const shell = file === tool.command && process.platform === 'win32' && (file.endsWith('.cmd') || (await shimsOf(file)).length > 0)
  const child = shell
    ? spawn([`"${file}"`, ...args].join(' '), { shell, env, stdio: ['inherit', 'pipe', 'inherit'], signal })
    : spawn(file, [...before, ...args], { env, stdio: ['inherit', 'pipe', 'inherit'], signal })
  const [output] = await Promise.all([text(child.stdout!), exitOf(child, tool, signal)])
  return output
}

/** Wait until a tool ends. */
function exitOf(child: ChildProcess, { command, install }: Tool, signal?: AbortSignal): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    child.on('close', resolve)
    child.on('error', error => reject('code' in error && error.code === 'ENOENT'
      ? new NimbaError('TOOL_NOT_INSTALLED', `This runs ${command}, which is not installed or not on the PATH. Install it with: ${install}`, { cause: error }) : error))
  }).catch((error: unknown) => {
    throwIfCancelled(signal)
    throw error
  })
}
