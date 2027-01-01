import type { FlowRunner, OptionSpecs } from '@db-lyon/flowkit'

/** The options of one task as the user typed them. */
export type Typed = Record<string, string>

export function assign(pair: string, options: Typed = {}): Typed {
  const at = pair.indexOf('=')
  if (at < 1) throw new Error('Expected name=value.')
  return { ...options, [pair.slice(0, at)]: pair.slice(at + 1) }
}

/** `deploy.check_only=true` addresses one task or step of a flow. */
export function assignStep(pair: string, steps: Record<string, Typed> = {}) {
  const at = pair.indexOf('.')
  if (at < 1) throw new Error('Expected task.name=value.')
  const step = pair.slice(0, at)
  return { ...steps, [step]: assign(pair.slice(at + 1), steps[step]) }
}

export const taskOptions = async (runner: FlowRunner, task: string, typed: Typed) =>
  readOptions(typed, (await runner.describeTask(task)).options_schema)

/** Each step is addressed by the name of its task, or by its path in the flow. */
export async function flowOptions(runner: FlowRunner, flow: string, typed: Record<string, Typed>) {
  const { steps } = await runner.run({ flowName: flow, plan: true, expandNestedFlows: true })
  return Object.fromEntries(await Promise.all(Object.entries(typed).map(async ([step, options]) => {
    const task = steps.find(({ type, name, path }) => type === 'task' && (name === step || path === step))?.name
    // The run refuses a step that the flow does not have, and names those it has.
    return [step, task === undefined ? options : await taskOptions(runner, task, options)] as const
  })))
}

/**
 * Gives each value the type that the task declares. JSON would turn the version 1.0 into the number 1, so an option
 * that takes text gets the text as it was typed, unless it is JSON for a list, an object, null or a boolean that the option takes too.
 */
export function readOptions(typed: Typed, specs: OptionSpecs = {}): Record<string, unknown> {
  return Object.fromEntries(Object.entries(typed).map(([name, text]) => {
    const types = [specs[name]?.type ?? []].flat() as string[]
    const value = json(text)
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    return [name, types.includes('string') && (kind === 'number' || kind === 'string' || !types.includes(kind)) ? text : value]
  }))
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
