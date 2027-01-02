#!/usr/bin/env node
import { metadataCommands } from './metadata.js'
import { actionCommands } from './action.js'
import { initCommand } from './setup/init.js'
import { doctorCommand } from './setup/doctor.js'
import { updateCommand } from './update.js'
import { feedbackCommands } from './feedback.js'
import { statusCommand } from './status.js'
import { settingsCommands } from './settings.js'
import { sessionCommands } from './session.js'
import { createRequire } from 'node:module'
import { Command } from 'commander'
import { remoteCommands } from './remote.js'
import { daemonCommands } from './daemon.js'
import { errorCommands } from './error.js'
import { flowCommands } from './flow.js'
import { importCommands } from './import.js'
import { displayedFailure } from './live-run.js'
import { mcpCommand } from './mcp.js'
import { orgCommands } from './org.js'
import { pluginCommands } from './plugin.js'
import { projectCommands } from './project.js'
import { publisherCommands } from './publisher.js'
import { recoverCommand } from './recover.js'
import { logError, stackOf, startRunLog } from './run-log.js'
import { serviceCommands } from './service.js'
import { sourceCommands } from './source.js'
import { taskCommands } from './task.js'
import { paint } from './run-style.js'
import { failure, isDebugging } from './terminal.js'

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string }
const program = new Command('nimba').description('Automate Salesforce with tasks and flows.').version(version)
  // So that a command can have a --version option of its own.
  .enablePositionalOptions()
  .configureHelp({
    styleTitle: text => paint('title', text.replace(/:$/, ''), process.stdout),
    styleCommandText: text => paint('active', text, process.stdout),
    styleOptionTerm: text => paint('active', text, process.stdout),
    styleSubcommandTerm: text => paint('active', text, process.stdout),
  })
  .configureOutput({ outputError: message => failure(message.replace(/^error: /, '')) })

program.commandsGroup('Development')
const delegated = process.env.NIMBA_SESSION_FILE !== undefined
for (const add of delegated ? [daemonCommands, sessionCommands, statusCommand] : [flowCommands, taskCommands, orgCommands, actionCommands, metadataCommands, daemonCommands, sessionCommands]) add(program)
if (!delegated) {
  program.commandsGroup('Project setup')
  for (const add of [initCommand, projectCommands, importCommands, sourceCommands, pluginCommands, settingsCommands, serviceCommands]) add(program)
  program.commandsGroup('Publishing and integrations')
  for (const add of [publisherCommands, mcpCommand, remoteCommands]) add(program)
  program.commandsGroup('Troubleshooting')
  for (const add of [statusCommand, doctorCommand, updateCommand, feedbackCommands, errorCommands, recoverCommand]) add(program)
} else mcpCommand(program)
program.commandsGroup('Help').helpCommand(true)
if (!delegated) program.addHelpText('after', `\n${paint('title', 'Examples', process.stdout)}\n  nimba org list\n  nimba flow info dev_org\n  nimba task run run_tests --org dev`)

/** Preserve the previous run log and keep recovery data out of it. */
const unlogged = ['init', 'doctor', 'update', 'feedback', 'status', 'action', 'plugin', 'settings', 'session', 'error', 'mcp', 'recover', 'daemon', 'remote']
program.hook('preSubcommand', (_program, command) => {
  if (!unlogged.includes(command.name()) && !(command.name() === 'org' && process.argv[3] === 'shell')) startRunLog(process.argv.slice(2), version)
})

program.parseAsync().catch((error: unknown) => {
  if (!displayedFailure(error)) failure(isDebugging() ? stackOf(error) : error instanceof Error ? error.message : String(error))
  logError(error)
  process.exitCode = 1
})
