import type { Command } from 'commander'
import { NimbaError } from '../errors.js'
import { invoke } from '../daemon/client.js'
import type { recoverReport } from '../recovery/command.js'
import { heading, printJson, success, table } from './terminal.js'

type Flags = Parameters<typeof recoverReport>[1]

export function recoverCommand(program: Command) {
  program.command('recover <failure>').description('Diagnose a failed Salesforce source validation from failure.json.')
    .option('--config <file>', 'Read recovery flows from a trusted manifest.')
    .option('--source <repo>', 'Read cited Apex classes from the reported Git revision.')
    .option('--patch <file>', 'Write a proposed patch to a new file.')
    .option('--verify-scratch', 'Reproduce and test repairs in fresh one-day scratch orgs.')
    .option('--json', 'Print the diagnosis and verification results as JSON.')
    .action(async (file: string, flags: Flags) => {
      const controller = new AbortController()
      const cancel = () => controller.abort()
      process.once('SIGINT', cancel)
      process.once('SIGTERM', cancel)
      try {
        const result = await invoke<Awaited<ReturnType<typeof recoverReport>>>(process.cwd(), { kind: 'recover', file, flags }, { signal: controller.signal })
        if (flags.json) printJson(result)
        else {
          if (result.outcome === 'passed') success('Repair verified')
          else heading(`Recovery · ${result.outcome}`)
          table([
            ['Diagnosis', result.summary],
            ['Evidence', result.evidence.join(' · ')],
            ['Model requests', String(result.requests)],
            ...result.attempts.map(({ result }, index): [string, string] => [`Attempt ${index + 1}`, result.kind]),
          ])
        }
      } catch (error) {
        if (error instanceof NimbaError) throw error
        throw new NimbaError('RECOVERY_FAILED', 'Recovery stopped. Check the failure report, model access and recovery settings.')
      } finally {
        process.off('SIGINT', cancel)
        process.off('SIGTERM', cancel)
      }
    })
}
