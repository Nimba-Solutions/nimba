import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { NimbaError } from '../errors.js'
import { windowsScript } from './windows-credentials.js'

type Operation = 'read' | 'write' | 'delete'
type Command = { file: string; args: string[]; env?: Record<string, string>; input?: string }

const service = 'nimba'
/** Windows Credential Manager holds 2,560 bytes, and a character takes two. */
const longest = 1280

/**
 * The command that reaches the platform's keychain. Other users can see a process's arguments,
 * so a secret travels on standard input.
 */
export function keychainCommand(platform: NodeJS.Platform, operation: Operation, name: string, secret = ''): Command {
  if (platform === 'win32') return {
    file: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', windowsScript],
    env: { NIMBA_KEYCHAIN_OPERATION: operation, NIMBA_KEYCHAIN_TARGET: `${service}/${name}` },
    input: secret,
  }
  if (platform === 'darwin') {
    // `security -i` reads whole commands from standard input. -X takes hexadecimal, which needs no quoting.
    if (operation === 'write') return {
      file: '/usr/bin/security', args: ['-i'],
      input: `add-generic-password -U -s "${service}" -a "${name}" -X ${Buffer.from(secret).toString('hex')}\n`,
    }
    const entry = ['-s', service, '-a', name]
    return { file: '/usr/bin/security', args: operation === 'read' ? ['find-generic-password', ...entry, '-w'] : ['delete-generic-password', ...entry] }
  }
  const entry = ['service', service, 'account', name]
  if (operation === 'write') return { file: 'secret-tool', args: ['store', '--label', 'Nimba', ...entry], input: secret }
  return { file: 'secret-tool', args: [operation === 'read' ? 'lookup' : 'clear', ...entry] }
}

/** The secret stored under `name`, or undefined when there is none. A keychain that cannot answer is an error. */
export async function readSecret(name: string): Promise<string | undefined> {
  const { found, output } = await run(keychainCommand(process.platform, 'read', name))
  return found ? output.trim() : undefined
}

export async function writeSecret(name: string, secret: string): Promise<void> {
  if (!/^[\x21-\x7e]+$/.test(secret) || secret.length > longest) {
    throw new NimbaError('SECRET_INVALID', `A secret is 1 to ${longest} characters, with no spaces or line breaks.`)
  }
  await run(keychainCommand(process.platform, 'write', name, secret))
  // `security -i` exits 0 even when the command it read has failed.
  if (await readSecret(name) !== secret) throw unavailable()
}

export async function deleteSecret(name: string): Promise<void> {
  await run(keychainCommand(process.platform, 'delete', name))
}

const unavailable = (cause?: unknown) => new NimbaError('KEYCHAIN_UNAVAILABLE', 'The operating system\'s keychain did not answer. '
  + `${process.platform === 'linux' ? 'Install secret-tool and unlock the keyring.' : 'Unlock it.'} For GitHub you can set GITHUB_TOKEN instead.`, { cause })

function run({ file, args, env, input }: Command): Promise<{ found: boolean; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, windowsHide: true, timeout: 30_000 })
    let output = ''
    let problem = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => { output += text })
    child.stderr.setEncoding('utf8').on('data', (text: string) => { problem += text })
    child.on('error', error => reject(unavailable(error)))
    child.on('close', code => {
      if (code === 0) resolve({ found: true, output })
      else if (isMissing(code, problem)) resolve({ found: false, output: '' })
      else reject(unavailable())
    })
    child.stdin.on('error', () => { /* a command that exits early closes its input; its exit code says why */ })
    child.stdin.end(input)
  })
}

/** `secret-tool` exits 1 both for a missing entry and for a failure, but explains only a failure. */
function isMissing(code: number | null, problem: string): boolean {
  if (process.platform === 'win32') return code === 3
  if (process.platform === 'darwin') return code === 44
  return code === 1 && !problem.trim()
}
