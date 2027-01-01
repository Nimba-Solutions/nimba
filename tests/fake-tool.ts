import type { SpawnOptions } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const real = process.getBuiltinModule('node:child_process').spawn
const scripts = new Map<string, string>()

/**
 * Starts a script from `fakeTool` in place of its tool, and everything else as usual. A test file puts it in place with
 * vi.mock('node:child_process', async original => ({ ...await original(), spawn: (await import('./fake-tool.js')).spawn }))
 */
export const spawn = (command: string, args: readonly string[], options: SpawnOptions) => {
  const script = scripts.get(command)
  return script ? real(process.execPath, [script, ...args], options) : real(command, args, options)
}

/** Run `script` in place of a tool, which shows what Nimba starts and how it uses the answer. It can use `args`, `after`, `read` and `write`. */
export async function fakeTool(folder: string, name: string, script: string) {
  const file = join(folder, `${name}.mjs`)
  await writeFile(file, `
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const after = flag => args[args.indexOf(flag) + 1]
const read = path => readFileSync(path, 'utf8')
const write = (path, value) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
${script}`)
  scripts.set(name, file)
}

export const removeFakeTools = () => scripts.clear()
