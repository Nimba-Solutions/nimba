import { FlowDefinitionSchema, FlowStepObjectSchema, FlowStepsSchema, refineFlowStep, StepCheckSchema, type FlowDefinition, type FlowRunner, type PlanStep } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { stepKinds } from '../tasks/installable.js'

const text = z.string().min(1).optional()
const status = z.enum(['required', 'recommended', 'optional'])
const kind = z.enum(stepKinds).optional()

/** What a customer sees of a step, under the name CumulusCI gives it. */
export const UiOptionsSchema = z.strictObject({
  name: z.string().min(1),
  description: text,
  /** An admin may leave out a `recommended` or an `optional` step. */
  status: status.default('required'),
  kind,
})
export type UiOptions = z.infer<typeof UiOptionsSchema>

/** What nimba.yml says about a step. For a step that becomes several, such as a nested flow, it goes under the name of each. */
type StepUi = { name?: string; description?: string; status?: UiOptions['status']; kind?: UiOptions['kind'] } | { [name: string]: StepUi }
const StepUiSchema: z.ZodType<StepUi> = z.union([
  z.strictObject({ name: text, description: text, status: status.optional(), kind }),
  z.record(z.string(), z.lazy(() => StepUiSchema)),
])

/** What a customer sees of a release as a whole, under the names CumulusCI gives a plan. One version of a product can have several. */
export const PlanSchema = z.strictObject({
  title: z.string().min(1),
  /** The plan's name in links. */
  slug: z.string().regex(/^[\w-]+$/, 'A slug holds letters, digits, _ and -').optional(),
  tier: z.enum(['primary', 'secondary', 'additional']).default('primary'),
  /** A plan that is not listed is found only by its link. */
  is_listed: z.boolean().default(true),
  /** Whose org it installs into: the customer's own (`user`), a scratch org made for the install (`devhub`), or either. */
  allowed_org_providers: z.array(z.enum(['user', 'devhub'])).min(1).default(['user']),
  /** Markdown, shown before an install, after one that finished, and after one that failed. */
  preflight_message: text,
  post_install_message: text,
  error_message: text,
})
export type Plan = z.infer<typeof PlanSchema>

/** What happens when a step or nested flow fails, as flowkit defines it. `retryDelay` is in milliseconds. */
export const FailureSchema = z.strictObject({
  ignore_failure: z.boolean().optional(),
  retries: z.number().int().nonnegative().optional(),
  retryDelay: z.number().int().nonnegative().optional(),
  retryOn: z.string().optional(),
})
export type Failure = z.infer<typeof FailureSchema>

/** `skip` and `hide` leave the step out, and `hide` does not show it. `optional` lets the admin leave it out. */
const action = z.enum(['error', 'warn', 'skip', 'optional', 'hide'])
export const CheckSchema = z.strictObject({
  /** The step or nested flow the check belongs to. Empty for the whole release. */
  path: z.string(),
  when: z.string(),
  action,
  message: z.string(),
})
export type Check = z.infer<typeof CheckSchema>

/** A `release_only` check counts in a release that holds the flow or step. An ordinary run of the flow ignores it. */
const flowChecks = z.array(StepCheckSchema.extend({ action, release_only: z.boolean().optional() })).optional()
type FlowChecks = z.infer<typeof flowChecks>
/** Typed as flowkit's, so that its loader accepts the flows. `runnable` takes out what flowkit does not have before a run. */
const checks = flowChecks as unknown as typeof FlowDefinitionSchema.shape.checks
const StepSchema = refineFlowStep(FlowStepObjectSchema.extend({ checks, ui_options: StepUiSchema.optional() }))
const HookSchema = z.array(StepSchema).optional()
/** A flow in nimba.yml: flowkit's, which can also say what a customer sees. */
export const FlowSchema = FlowDefinitionSchema.extend({
  steps: z.record(FlowStepsSchema.keyType, StepSchema).default({}),
  on_start: HookSchema, on_success: HookSchema, on_failure: HookSchema, finally: HookSchema,
  checks,
  plan: PlanSchema.optional(),
})
export type Flow = z.infer<typeof FlowSchema>

export const hooks = ['on_start', 'on_success', 'on_failure', 'finally'] as const
export type Hook = typeof hooks[number]

/** Whether a continued install runs this hook again. `on_success` runs only once its flow has finished. */
export const repeatedHook = (name: string) => name !== 'on_success' && (hooks as readonly string[]).includes(name)

/** The flow as flowkit runs it. Without an admin to choose, an `optional` step runs, and `hide` is the same as `skip`. */
export function runnable(flow: Flow): FlowDefinition {
  const plain = (checks: FlowChecks) => checks?.flatMap(({ action, release_only, ...check }) =>
    action === 'optional' || release_only ? [] : [{ ...check, action: action === 'hide' ? 'skip' as const : action }])
  const step = <Step extends { checks?: FlowChecks }>(own: Step) => ({ ...own, ...own.checks && { checks: plain(own.checks) } })
  return {
    ...flow, ...flow.checks && { checks: plain(flow.checks) },
    steps: Object.fromEntries(Object.entries(flow.steps).map(([number, own]) => [number, step(own)])),
    ...Object.fromEntries(hooks.flatMap(hook => flow[hook] ? [[hook, flow[hook].map(step)]] : [])),
  }
}

type Options = Record<string, unknown>
type ByTask = Record<string, Options>
/** `ui` is what the flows say about the step. For a step that becomes several, its keys can be their names. */
type TaskStep = { path: string; name: string; options: Options; ui: Options }
type OpenedFlow = {
  steps: TaskStep[]
  /** The `when` of each step and nested flow that has one, by path. */
  conditions: Record<string, string>
  failures: Record<string, Failure>
  checks: Check[]
}

/** A flow's task steps, in order, with nested flows opened up and their options handed down as flowkit does. */
export function openFlow(flowName: string, flows: Record<string, Flow>, runner: FlowRunner): OpenedFlow {
  const opened: OpenedFlow = { steps: [], conditions: {}, failures: {}, checks: [] }

  function addFlow(name: string, path: string, inherited: { options: ByTask; ui: ByTask }, parents: string[]) {
    const flow = flows[name]
    if (!flow) throw new NimbaError('FLOW_NOT_FOUND', `This project has no flow named ${name}.`)
    if (parents.includes(name)) throw new NimbaError('INVALID_FLOW', `The flow ${name} runs itself.`)
    addChecks(path, `The flow ${name}`, flow.checks)

    function addSteps(steps: Flow['steps'], hook?: Hook) {
      for (const step of runner.resolveExecutionPlan(runnable({ steps }), new Set())) {
        const at = join(path, hook, step.stepNumber)
        if (step.skipped || step.when === false) continue
        const own = steps[step.stepNumber]!
        if (typeof step.when === 'string') opened.conditions[at] = step.when
        addChecks(at, `Step ${at} (${step.name})`, own.checks)
        const failure = failureOf(step, hook)
        if (failure) opened.failures[at] = failure
        if (step.type === 'task') {
          opened.steps.push({ path: at, name: step.name, options: { ...inherited.options[step.name], ...step.options }, ui: { ...inherited.ui[step.name], ...own.ui_options } })
        } else {
          // flowkit puts the name of a repository before its tasks, also in `options`, but it does not know `ui_options`.
          const scope = name.slice(0, name.lastIndexOf(':') + 1)
          const ui = Object.fromEntries(Object.entries(own.ui_options ?? {}).map(([task, value]) => [scope + task, value]))
          addFlow(step.name, at, { options: handDown(inherited.options, step, at), ui: handDown(inherited.ui, { name: step.name, options: ui }, at, 'ui_options') }, [...parents, name])
        }
      }
    }

    // The order in which they run.
    if (flow.on_start) addSteps(numbered(flow.on_start), 'on_start')
    addSteps(flow.steps)
    for (const hook of ['on_success', 'on_failure', 'finally'] as const) if (flow[hook]) addSteps(numbered(flow[hook]), hook)
  }

  function addChecks(path: string, owner: string, checks: FlowChecks = []) {
    for (const { when, action, message } of checks) {
      if (when === false) continue
      if (!message && (action === 'error' || action === 'warn')) throw new NimbaError('NOT_PUBLISHABLE', `${owner} has a check with no message. The customer needs one.`)
      if (when === true && action === 'error') throw new NimbaError('NOT_PUBLISHABLE', `${owner} has a check that always fails: ${message}`)
      opened.checks.push({ path, when: String(when), action, message: message ?? '' })
    }
  }

  addFlow(flowName, '', { options: {}, ui: {} }, [])
  return opened
}

const join = (...names: (string | number | undefined)[]) => names.filter(name => name !== undefined && name !== '').join('/')
const numbered = (steps: NonNullable<Flow[Hook]>): Flow['steps'] => Object.fromEntries(steps.map((step, index) => [index + 1, step]))

/** flowkit does not read `ignore_failure` on the steps of a hook. */
function failureOf({ ignore_failure, retries, retryDelay, retryOn }: PlanStep, hook: Hook | undefined): Failure | undefined {
  const failure = {
    ...ignore_failure && !hook && { ignore_failure },
    ...retries && { retries, ...typeof retryDelay === 'number' && { retryDelay }, ...retryOn !== undefined && { retryOn } },
  }
  return Object.keys(failure).length ? failure : undefined
}

/** What a flow step says is for tasks inside that flow, by task name. The closest flow wins. */
export function handDown(inherited: ByTask, { name, options = {} }: Pick<PlanStep, 'name' | 'options'>, path: string, what = 'options'): ByTask {
  const merged = { ...inherited }
  for (const [task, own] of Object.entries(options)) {
    if (!isOptions(own)) throw notPublishable(path, name, `gives ${task} a value in its ${what}. On a flow, they go under the name of a task`)
    merged[task] = { ...inherited[task], ...own }
  }
  return merged
}

export const isOptions = (value: unknown): value is Options => typeof value === 'object' && value !== null && !Array.isArray(value)

export const notPublishable = (path: string, name: string, reason: string) =>
  new NimbaError('NOT_PUBLISHABLE', `Step ${path} (${name}) ${reason}.`)
