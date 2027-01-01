import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'

export type Values = Record<string, unknown>
export type CciTask = { class_path?: string; description?: string; group?: string; options?: Values | null }
export type CciCheck = { when?: string | boolean; action?: string; message?: string }
export type CciStep = {
  task?: string; flow?: string; options?: Values | null; when?: string | boolean; ignore_failure?: boolean
  /** Only a plan uses these. */
  checks?: CciCheck[]; ui_options?: unknown
}
export type CciFlow = { description?: string; steps?: Record<string, CciStep> | null }
/** What MetaDeploy publishes. */
export type CciPlan = CciFlow & { title?: string; checks?: CciCheck[] } & Values
export type CciConfig = { plans?: Record<string, CciPlan>; project?: Values; tasks?: Record<string, CciTask>; flows?: Record<string, CciFlow> } & Values

/** CumulusCI reads YAML 1.1, where `yes` and `on` are booleans. */
const booleans = new yaml.Type('tag:yaml.org,2002:bool', {
  kind: 'scalar',
  resolve: (text: unknown) => typeof text === 'string' && /^(yes|no|on|off|true|false)$/i.test(text),
  construct: (text: string) => /^(yes|on|true)$/i.test(text),
})
const schema = yaml.DEFAULT_SCHEMA.extend({ implicit: [booleans] })

export const isValues = (value: unknown): value is Values => typeof value === 'object' && value !== null && !Array.isArray(value)

export function readCumulusCI(file: string): CciConfig {
  const config = yaml.load(readFileSync(file, 'utf8'), { schema, json: true }) ?? {}
  if (!isValues(config)) throw new Error(`${file} is not a mapping.`)
  return config
}

/** CumulusCI's own tasks, flows and project settings, which every cumulusci.yml extends. */
export const standard = readCumulusCI(join(import.meta.dirname, '..', 'standard-flows.yml'))

/** A project over the standard configuration, by CumulusCI's rules: lists append, and null changes nothing. */
export function overStandard(project: CciConfig): CciConfig {
  const base = structuredClone(standard)
  for (const [name, flow] of Object.entries(project.flows ?? {})) {
    const steps = base.flows?.[name]?.steps
    for (const [number, step] of Object.entries(flow?.steps ?? {})) {
      const replaced = steps?.[number]
      const kind = kindOf(step)
      if (steps && replaced && kind && kind !== kindOf(replaced)) delete steps[number]
    }
  }
  const merged = merge(base, project) as CciConfig
  for (const flow of Object.values(merged.flows ?? {})) {
    for (const step of Object.values(flow?.steps ?? {})) {
      if (step.task !== undefined && step.flow !== undefined) delete step[kindOf(step) === 'task' ? 'flow' : 'task']
    }
  }
  return merged
}

/** `flow: None` beside a task is the old way to write that the task replaces a flow. */
function kindOf(step: CciStep): 'task' | 'flow' | undefined {
  if (step.flow !== undefined && (step.flow !== 'None' || step.task === undefined)) return 'flow'
  return step.task === undefined ? undefined : 'task'
}

function merge(base: unknown, own: unknown): unknown {
  if (own === null || own === undefined) return base
  if (Array.isArray(base)) return base.concat(own)
  if (!isValues(base)) return own
  if (!isValues(own)) throw new Error(`cumulusci.yml gives ${JSON.stringify(own)} where CumulusCI expects a mapping.`)
  const merged = { ...base }
  for (const [key, value] of Object.entries(own)) merged[key] = Object.hasOwn(base, key) ? merge(base[key], value) : value
  return merged
}

/** Steps in the order CumulusCI runs them: 2 comes before 2.1, and 2.1 before 3. */
export const stepsOf = (flow: CciFlow | undefined): [string, CciStep][] => Object.entries(flow?.steps ?? {}).sort(([a], [b]) => {
  const [left, right] = [a.split('.').map(Number), b.split('.').map(Number)]
  const at = left.findIndex((part, index) => part !== right[index])
  return at < 0 ? left.length - right.length : left[at]! - (right[at] ?? -1)
})
