import { setTimeout as pause } from 'node:timers/promises'
import type { Command } from 'commander'
import { remote, serveRemote } from '../daemon/remote.js'
import { printJson } from './terminal.js'

export function remoteCommands(program: Command) {
  const commands = program.command('remote').description('Run approved tasks and flows on a pinned remote checkout.')
  commands.command('serve <profile>').description('Serve a host profile over mutual TLS.')
    .action(async (profile: string) => {
      const gateway = await serveRemote(profile)
      printJson({ port: gateway.port })
      const stop = () => { void gateway.close() }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })

  for (const mode of ['start', 'run']) {
    commands.command(mode + ' <profile> <kind> <name>')
      .description(mode === 'start' ? 'Submit a task or flow and print its run ID.' : 'Wait for completion. Only success exits with zero.')
      .requiredOption('--target <name>', 'target approved by the host')
      .requiredOption('--turn <uuid>', 'reuse this UUID only for the same submission')
      .action(async (profile: string, kind: string, name: string, { target, turn }: { target: string; turn: string }) => {
        const client = await remote(profile)
        let run = await client.start({ kind, name, target, turnId: turn })
        if (mode === 'run') {
          while (run.state === 'running' || run.state === 'cancelling') {
            await pause(1000)
            run = await client.get(run.id)
          }
          if (run.state !== 'succeeded') process.exitCode = 1
        }
        printJson(run)
      })
  }
  commands.command('list <profile>').description('List runs submitted through the gateway.')
    .action(async (profile: string) => printJson(await (await remote(profile)).list()))
  commands.command('status <profile> <id>').description('Read the current state of a remote run.')
    .action(async (profile: string, id: string) => printJson(await (await remote(profile)).get(id)))
  commands.command('events <profile> <id>').description('Read remote lifecycle events.')
    .option('--after <cursor>', 'last sequence number received', Number, 0)
    .action(async (profile: string, id: string, { after }: { after: number }) =>
      printJson(await (await remote(profile)).events(id, after)))
  commands.command('cancel <profile> <id>').description('Cancel an active remote run. Salesforce may finish work it already accepted.')
    .action(async (profile: string, id: string) => printJson(await (await remote(profile)).cancel(id)))
}
