import type { Command } from 'commander'
import { NimbaError } from '../errors.js'
import { inspectPlugin, listPlugins, managePlugins, pluginView, searchPlugins } from '../plugins.js'
import { ask, heading, print, printJson, table, warn } from './terminal.js'

type PluginInfo = Awaited<ReturnType<typeof listPlugins>>[number]
type Operation = Parameters<typeof managePlugins>[1]

export function pluginCommands(program: Command) {
  const group = program.command('plugin').description('Manage plugins for this project.')
  group.command('search [query]').description('Search npm for packages tagged nimba-plugin.')
    .option('--json', 'print JSON')
    .action(async (query: string | undefined, { json }: { json?: boolean }) => {
      const matches = await searchPlugins(query ?? '')
      if (json) return printJson(matches)
      if (!matches.length) return print('No matching plugins on npm.')
      heading('npm packages · unverified')
      table(matches.map(item => [item.name, item.version]))
    })
  group.command('inspect <package>').description('Check a local or npm plugin before installation.')
    .option('--json', 'print JSON')
    .action(async (spec: string, { json }: { json?: boolean }) => {
      const info = await inspectPlugin(spec)
      if (json) return printJson(info)
      heading(info.name + '@' + info.version)
      table([
        ['Integrity', info.integrity],
        ['Permissions', info.permissions.join(', ')],
        ['Tasks', info.tasks.join(', ') || 'none'],
        ['Flows', info.flows.join(', ') || 'none'],
        ['HTML page', info.ui ? 'yes' : 'no'],
      ])
      if (info.daemon) warn('Once approved, plugin code runs in the daemon with your account’s privileges.')
    })
  group.command('list').description('Show plugin versions, status and permissions.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => show(await listPlugins(process.cwd()), json))
  group.command('ui <name>').description('Print the path to a plugin’s verified HTML page.')
    .option('--json', 'print JSON')
    .action(async (name: string, { json }: { json?: boolean }) => {
      const path = await pluginView(process.cwd(), name)
      if (json) return printJson({ path })
      print(path)
    })

  function change(operation: Operation, argument: string, description: string) {
    const command = group.command(operation + ' ' + argument).description(description).option('--json', 'print JSON')
    if (operation !== 'uninstall') command.option('--trust', 'approve all requested plugin permissions for this operation')
    command.action(async (spec: string | undefined, { json }: { json?: boolean }) => {
      const trusted = command.getOptionValueSource('trust') === 'cli'
      const plugins = await managePlugins(process.cwd(), operation, spec, info => approve(info, trusted))
      show(plugins, json, operation)
    })
  }

  change('install', '[package]', 'Install an npm package or local path. Omit the package to restore the lockfile.')
  change('update', '<package>', 'Update a plugin by name, name@version or local path.')
  change('uninstall', '<name>', 'Remove a plugin from this project.')
}

function permissions(info: PluginInfo) {
  if (info.status === 'missing' || info.status === 'changed') return 'unknown'
  return info.permissions.length ? info.permissions.join(', ') : 'none'
}

async function approve(info: PluginInfo, trusted: boolean): Promise<boolean> {
  if ([info.name, info.version, info.integrity, ...info.permissions].some(value => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))) {
    throw new NimbaError('INVALID_PLUGIN', 'Plugin metadata contains control characters.')
  }
  warn([
    info.name + '@' + info.version,
    'Integrity  ' + info.integrity,
    'Permissions  ' + permissions(info),
    info.daemon ? 'Plugin code runs in the daemon with your account’s privileges.' : 'Plugin workflows can run project tasks.',
  ].join('\n'))
  if (trusted) return true
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    warn('Review the plugin before approving it with --trust.')
    return false
  }
  return /^(y|yes)$/i.test(await ask('Trust this plugin and grant these permissions? [y/N] '))
}

function show(plugins: PluginInfo[], json?: boolean, operation?: Operation) {
  if (json) return printJson(plugins)
  if (!plugins.length) return print(operation ? 'No plugins changed.' : 'No plugins configured.')
  table(plugins.map(info => [info.name + '@' + info.version,
    operation === 'uninstall' ? 'removed' : info.status + ' · permissions ' + permissions(info)]))
}
