import { GuardRegistry, guardContextBase, runGuarded, type Guard } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { throwIfCancelled, type RequestGuard } from '../salesforce/guards.js'
import { Org } from '../salesforce/org.js'
import { groundingInputs, type GroundingConfig } from '../salesforce/grounding.js'
import type { OrgRequest } from '../salesforce/requests.js'
import { hostedTool, sfCommand, type HostedTool, type SfCommand } from './bridge-transports.js'

type Descriptor = { name: string; effect: 'read' | 'write'; transport: 'native' | 'sf' | 'hosted'
  provider?: 'sf-metadata-grounding'; inputSchema?: object }
type Spec<Input extends z.ZodType, Output extends z.ZodType> = Omit<Descriptor, 'transport'> & {
  input: Input
  output: Output
}
type Action<Input extends z.ZodType, Output extends z.ZodType> = Spec<Input, Output> & {
  run(org: Org, args: z.output<Input>, signal?: AbortSignal): Promise<z.input<Output>>
}
type BridgeCall = OrgRequest & Descriptor
export type BridgeGuard = Guard<BridgeCall>
type Registered = Descriptor & {
  execute(org: Org, input: unknown, signal?: AbortSignal): Promise<unknown>
}

export class OrgBridge {
  private readonly actions = new Map<string, Registered>()
  private readonly guards: GuardRegistry<BridgeCall>

  constructor(guards: Iterable<BridgeGuard> = [], private readonly requests: readonly RequestGuard[] = []) {
    this.guards = new GuardRegistry<BridgeCall>().registerAll(guards)
    this.native({
      name: 'query', effect: 'read',
      input: z.strictObject({ soql: z.string().min(1), tooling: z.boolean().optional() }),
      output: z.object({ records: z.array(z.record(z.string(), z.unknown())), totalSize: z.int().nonnegative() }),
      async run({ connection }, { soql, tooling }) {
        const { records, totalSize } = await (tooling ? connection.tooling : connection).query(soql)
        return { records, totalSize }
      },
    })
  }

  connect(username: string) {
    return Org.connect(username, this.requests)
  }

  list(): Descriptor[] {
    return Array.from(this.actions.values(), ({ execute, ...descriptor }) => descriptor)
  }

  native<I extends z.ZodType, O extends z.ZodType>(spec: Action<I, O>) {
    this.add('native', spec)
  }

  sf<I extends z.ZodType>(spec: Spec<I, z.ZodType> & SfCommand) {
    this.add('sf', { ...spec, run: sfCommand(spec) })
  }

  hosted<I extends z.ZodType>(spec: Spec<I, z.ZodType> & HostedTool) {
    this.add('hosted', { ...spec, run: hostedTool(spec) })
  }

  grounding(directory: string, path: string, config: GroundingConfig) {
    for (const tool of ['describe_metadata', 'search_metadata', 'query_metadata'] as const) {
      if (!config.tools[tool]) continue
      const input = groundingInputs[tool]
      this.add('hosted', {
        name: 'hosted_' + tool, effect: 'read', provider: 'sf-metadata-grounding',
        inputSchema: z.toJSONSchema(input), input, output: z.json(),
        run: (org, args, signal) => org.runGrounding(directory, path, { config, tool, input: args }, signal),
      })
    }
  }

  private add<I extends z.ZodType, O extends z.ZodType>(transport: Descriptor['transport'], spec: Action<I, O>) {
    const { name, effect, input, output, run } = spec
    if (!/^[a-z][a-z0-9_]{0,99}$/.test(name) || this.actions.has(name) || !['read', 'write'].includes(effect)
      || (transport !== 'native' && !name.startsWith(transport + '_'))) {
      throw new NimbaError('BRIDGE_REGISTRATION', 'Invalid or duplicate Salesforce action.')
    }
    this.actions.set(name, {
      name, transport, effect,
      ...spec.provider && { provider: spec.provider, inputSchema: spec.inputSchema },
      execute: async (org, raw, signal) => {
        const args = input.safeParse(raw)
        if (!args.success) throw new NimbaError('BRIDGE_INPUT', 'Invalid Salesforce action arguments.')
        const request = { ...guardContextBase(), name, transport, effect, org: org.identity,
          method: 'ACTION', path: name, writes: effect !== 'read' }
        const result = await runGuarded(request, this.guards, async () => {
          throwIfCancelled(signal)
          return run(org, args.data, signal)
        })
        const parsed = output.safeParse(result)
        if (!parsed.success) throw new NimbaError('BRIDGE_OUTPUT', 'The Salesforce action returned an incomplete result.')
        return parsed.data
      },
    })
  }

  async invoke(org: Org, name: string, input: unknown, signal?: AbortSignal) {
    throwIfCancelled(signal)
    const action = this.actions.get(name)
    if (!action) throw new NimbaError('BRIDGE_UNKNOWN', 'No registered Salesforce action has that name.')
    return action.execute(org, input, signal)
  }
}
