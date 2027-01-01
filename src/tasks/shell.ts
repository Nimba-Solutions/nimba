import { ShellTask, type OptionSpecs, type ShellTaskOptions, type TaskContext } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { noTimeLimit } from '../options.js'
import { enforce } from '../policy.js'

type Options = Omit<ShellTaskOptions, 'env' | 'inheritEnv'> & { env?: string | Record<string, unknown>; pass_env?: boolean }

/** flowkit's shell task, without its limit of five minutes. It stops when the run is cancelled. */
export class Shell extends ShellTask {
  static override description = 'Run a command.'
  static override optionsSchema: OptionSpecs = {
    command: { type: 'string', required: true, description: 'The command.' },
    cwd: { type: 'string', description: 'The folder to run it in.' },
    timeout: { type: 'integer', description: 'The most milliseconds the command may take. There is no limit by default.' },
    env: { type: ['object', 'string'], description: 'Environment variables for the command, by name, or the same as a JSON text.' },
    pass_env: { type: 'boolean', default: true, description: 'Whether the command also gets the environment that Nimba runs in. Without it, it gets only env.' },
    interactive: { type: 'boolean', default: false, description: 'Let a person answer the command in the terminal. Its output is not logged. Without a terminal, the command runs as usual.' },
  }

  constructor(context: TaskContext, { env, pass_env, interactive, ...options }: Options) {
    super(context, {
      signal: context.signal, timeout: noTimeLimit, ...options,
      ...env !== undefined && { env: variables(env) }, ...pass_env !== undefined && { inheritEnv: pass_env },
      // A program that runs Nimba, such as an MCP client, can use its input and output for messages.
      interactive: interactive === true && process.stdin.isTTY === true,
    })
  }

  override async execute() {
    enforce('scripts')
    return super.execute()
  }
}

/** YAML reads some values as numbers or booleans, and a command gets only text. */
function variables(env: string | Record<string, unknown>): Record<string, string> {
  let given: unknown = env
  try {
    if (typeof env === 'string') given = JSON.parse(env)
  } catch {
    given = undefined
  }
  const isFlat = typeof given === 'object' && given !== null && !Array.isArray(given) && Object.values(given).every(value => ['string', 'number', 'boolean'].includes(typeof value))
  // The values can be secrets, so the message leaves them out.
  if (!isFlat) throw new NimbaError('INVALID_OPTIONS', 'env must hold one text for each name.')
  return Object.fromEntries(Object.entries(given as object).map(([name, value]) => [name, String(value)]))
}
