import { createRequire } from 'node:module'
import type { Command } from 'commander'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { print, printJson, table } from './terminal.js'

export function updateCommand(program: Command) {
  program.command('update').description('Check GitHub releases without installing anything.')
    .option('--version <version>', 'check one exact release, without the v prefix')
    .option('--json', 'print JSON')
    .action(async (options: { version?: string; json?: boolean }) => {
      const { checkRelease } = await import('../../scripts/install.mjs')
      const installed = z.string().parse(createRequire(import.meta.url)('../../package.json').version)
      const result = (() => {
        try { return checkRelease(installed, options.version) }
        catch (error) {
          throw new NimbaError('UPDATE_CHECK', error instanceof Error ? error.message : 'Check GitHub release access.')
        }
      })()
      if (options.json) return printJson(result)
      table([
        ['Installed Nimba', installed], ['Node.js', result.node], ['Release', result.version],
        ['SHA-256', result.sha256 ?? 'Ask the release maintainer for the checksum.'],
        ['GitHub', result.release],
      ])
      if (installed === result.version) return print('You already have this release.')
      if (!result.newer) return print('No newer version found.')
      if (result.sha256) {
        print('Confirm the checksum with the release maintainer. Preview from a trusted Nimba checkout.')
        print('node scripts/install.mjs update --version ' + result.version + ' --sha256 ' + result.sha256 + ' --preview')
      }
    })
}
