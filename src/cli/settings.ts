import type { Command } from 'commander'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { changeSettings, settings } from '../policy.js'
import { heading, printJson, table } from './terminal.js'

type Snapshot = ReturnType<typeof settings>
type Options = { user?: boolean; preview?: boolean; revision?: string; json?: boolean }

const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const field = z.string().min(1).refine(text => !controls.test(text))
const route = z.strictObject({ provider: field, model: field, endpoint: field.optional() })

function parse(name: string, value: string) {
  if (name === 'embeddingModel') return value
  if (name === 'maxRequests') {
    if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
    throw new NimbaError('INVALID_SETTING', 'Set maxRequests to a positive integer.')
  }
  if (name === 'model') {
    try {
      return route.parse(JSON.parse(value))
    } catch {
      throw new NimbaError('INVALID_SETTING', 'Set model to a JSON object with provider, model and an optional endpoint.')
    }
  }
  if (value !== 'allow' && value !== 'deny') throw new NimbaError('INVALID_SETTING', 'Choose allow or deny.')
  return value
}

function checkName(snapshot: Snapshot, name?: string) {
  if (name !== undefined && !Object.hasOwn(snapshot.entries, name)) {
    throw new NimbaError('UNKNOWN_SETTING', 'Run nimba settings list to see available settings.')
  }
}

function show(snapshot: Snapshot, name: string | undefined, options: Options) {
  const { user, project } = snapshot
  const entries = Object.entries(snapshot.entries).filter(([key]) => name === undefined || key === name)
  if (options.json) return printJson({ user, project, entries: Object.fromEntries(entries) })
  const clean = (text: string) => text.replace(new RegExp(controls, 'gu'), '�')
  const rows: [string, string][] = []
  for (const [key, entry] of entries) {
    const value = entry.value === null ? key === 'embeddingModel' ? 'Not configured' : 'Built-in limit only'
      : typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value)
    const lines = [value + ' · ' + entry.source, entry.description, ...entry.ignored.map(reason => 'Ignored · ' + reason)]
    rows.push([clean(key), lines.map(clean).join('\n')])
  }
  if (options.preview) heading('Preview only. No settings saved.')
  table(rows)
  table([['Project revision', clean(project)], ['User revision', clean(user)]])
}

function change(name: string, value: string | null, options: Options) {
  const root = process.cwd()
  const current = settings(root)
  checkName(current, name)
  const scope = options.user ? 'user' : 'project'
  const patch = { [name]: value === null ? null : parse(name, value) }
  const result = changeSettings(root, scope, options.revision ?? current[scope], patch, !!options.preview)
  show(result, name, options)
}

export function settingsCommands(program: Command) {
  const group = program.command('settings').description('Inspect and change project and user settings.')
  group.command('list [name]').description('Show effective values, sources and ignored settings.')
    .option('--json', 'print JSON')
    .action((name: string | undefined, options: Options) => {
      const current = settings(process.cwd())
      checkName(current, name)
      show(current, name, options)
    })
  const edit = (command: string) => group.command(command)
    .option('--user', 'apply to all your projects (default: this checkout only)')
    .option('--revision <revision>', 'require this revision of the selected settings')
    .option('--preview', 'show the result without saving')
    .option('--json', 'print JSON')
  edit('set <name> <value>').description('Choose allow or deny. Use a local model name for embeddingModel, JSON for model and an integer for maxRequests.')
    .action(change)
  edit('reset <name>').description('Remove the setting from the selected scope.')
    .action((name: string, options: Options) => change(name, null, options))
}
