import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { salesforceCliCommand } from './external-tool.js'
import { Shell } from './shell.js'
import { OrgTask, type NimbaContext } from './task.js'

type Options = { command: string; extra?: string; timeout?: number }
const optionsSchema: OptionSpecs = {
  command: { type: 'string', required: true, description: 'The Salesforce CLI command, without sf.' },
  extra: { type: 'string', description: 'More options for the command.' },
  timeout: { type: 'integer', description: 'The most milliseconds the command may take. There is no limit by default.' },
}

/** Run a command in the project's folder. A command that names an org would escape the rules for the org it changes. */
function sf({ command, extra = '', timeout }: Options, context: NimbaContext, target = ''): Promise<TaskResult> {
  const line = `"${salesforceCliCommand()}" ${command} ${extra}`.trimEnd()
  if (/\s["']?(-o|--target-org|-u|--targetusername)/.test(line)) {
    throw new NimbaError('INVALID_OPTIONS', 'Leave the org out of the command. The dx task runs it against the org of the run.')
  }
  return new Shell(context, { command: line + target, cwd: context.projectDir, ...timeout !== undefined && { timeout } }).execute()
}

export class OrgSalesforceCli extends OrgTask<Options> {
  static override description = 'Run a Salesforce CLI command against the org. Nimba treats every command as one that changes the org.'
  static override optionsSchema = optionsSchema

  execute(): Promise<TaskResult> {
    return this.org.whileAnotherProgramWrites('sf', () => sf(this.options, this.ctx, ` --target-org "${this.org.identity.username}"`))
  }
}

export class SalesforceCli extends BaseTask<Options> {
  declare protected ctx: NimbaContext
  static override description = 'Run a Salesforce CLI command that needs no org.'
  static override optionsSchema = optionsSchema

  get taskName() { return 'SalesforceCli' }

  async execute(): Promise<TaskResult> { return sf(this.options, this.ctx) }
}
