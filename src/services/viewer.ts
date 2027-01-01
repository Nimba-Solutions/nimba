import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const openers: Partial<Record<NodeJS.Platform, [string, ...string[]]>> = {
  win32: ['rundll32', 'url.dll,FileProtocolHandler'],
  darwin: ['open'],
}

/** Open an address or a file in the program that this computer opens it with. An error can hold the whole address. */
export async function openInViewer(target: string): Promise<void> {
  const [command, ...args] = openers[process.platform] ?? ['xdg-open']
  await promisify(execFile)(command, [...args, target])
}
