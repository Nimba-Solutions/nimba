import type { Command } from 'commander'
import { z } from 'zod'
import { bridgeConfigPath } from '../daemon/bridge-config.js'
import { invoke } from '../daemon/client.js'
import { print, printJson, runOptions } from './terminal.js'

export function actionCommands(program: Command) {
  const group = program.command('action').description('Inspect and run registered Salesforce actions.')
  group.command('config').description('Print the path to this project’s action configuration.')
    .option('--oauth', 'Print the separate Metadata Grounding token file path.')
    .action((flags: { oauth?: boolean }) => print(bridgeConfigPath(process.cwd()) + (flags.oauth ? '.oauth.json' : '')))
  group.command('discover').description('Review Salesforce Metadata Grounding tools and proposed registrations without enabling them.')
    .requiredOption('--org <alias>', 'Use an existing org with Metadata Grounding enabled.')
    .action(async (flags: { org: string }) =>
      printJson(await invoke(process.cwd(), { kind: 'discoverGrounding', name: flags.org }, runOptions(flags.org))))
  group.command('list').description('List actions, transports and access levels as JSON.')
    .action(async () => printJson(await invoke(process.cwd(), { kind: 'actions' })))
  group.command('run <action>').description('Run an action and print its JSON result.')
    .requiredOption('--org <alias>', 'Use an existing org.')
    .option('--input <json>', 'Supply a JSON object.', '{}')
    .action(async (action: string, flags: { org: string; input: string }) => {
      const input = z.record(z.string(), z.unknown()).parse(JSON.parse(flags.input))
      printJson(await invoke(process.cwd(), { kind: 'action', name: flags.org, action, input }, runOptions(flags.org)) ?? null)
    })
}
