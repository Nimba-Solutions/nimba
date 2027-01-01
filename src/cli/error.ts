import type { Command } from 'commander'
import { createHash } from 'node:crypto'
import { NimbaError } from '../errors.js'
import { createGist } from '../services/github.js'
import { logFile, readRunLog } from './run-log.js'
import { heading, print, success, table } from './terminal.js'

export function errorCommands(program: Command) {
  const error = program.command('error').description('Inspect or share the last command log.')

  error.command('info').description('Show the last error and stack trace.').action(() => {
    const log = lastRun()
    heading('Last command')
    table([['Command', log.command], ['Finished', log.ended], ['Versions', log.versions], ['Log', logFile()]])
    print()
    if (!log.error) return success('No error recorded.')
    heading('Error and stack trace')
    print(log.error)
  })

  error.command('gist').description('Preview a summary of the last command before sharing it on GitHub.')
    .option('--publish <digest>', 'Share the preview as a secret gist. Anyone with the link can read it.')
    .action(async ({ publish }: { publish?: string }) => {
      const { command, started, ended, versions, error } = lastRun()
      const group = /^nimba (flow|task|org|project|import|service|source|publisher)\b/.exec(command)?.[0] ?? 'nimba'
      const version = /^Nimba \d+\.\d+\.\d+(?:-beta\.\d+)?, Node\.js \d+\.\d+\.\d+, (?:linux|darwin|win32) (?:arm64|x64|ia32|arm)$/.test(versions)
        ? versions : 'Unknown versions'
      const time = (value: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : 'unknown'
      const summary = [version, group, `${time(started)} to ${time(ended)}`, error === undefined ? 'No error recorded' : 'Error recorded'].join('\n')
      const digest = createHash('sha256').update(summary).digest('hex')
      if (publish === undefined) {
        print(summary)
        print('\nAnyone with the link can read this gist. To publish it, run')
        print(`nimba error gist --publish ${digest}`)
        return
      }
      if (publish !== digest) throw new NimbaError('STALE_PREVIEW', 'Run nimba error gist to review the current summary.')
      print(await createGist('Nimba run', 'nimba-run.txt', summary))
    })
}

function lastRun() {
  const log = readRunLog()
  if (!log) throw new NimbaError('NO_LOG', `No command log at ${logFile()}.`)
  return log
}
