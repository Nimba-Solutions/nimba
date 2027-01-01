import type { BaseTask, FlowDefinition, OptionSpecs } from '@db-lyon/flowkit'
import { parseCondition } from '../conditions/condition.js'
import { lookup } from '../conditions/evaluate.js'
import { NimbaError } from '../errors.js'
import { CheckSchema } from '../publisher/steps.js'
import { builtInTasks } from '../tasks/index.js'
import { freezable, installable } from '../tasks/installable.js'
import { classes } from './classes.js'
import { isValues, stepsOf, type CciCheck, type CciConfig, type CciFlow, type CciPlan, type CciStep, type Values } from './cumulusci.js'
import { missingOptions } from './missing-options.js'
import { planSettings, uiOptions } from './plans.js'
import { standardSteps } from './standard-steps.js'

/** Something the import left out, and what the user can do about it. */
export type Omission = { kind: string; name: string; reason: string; fix: string }
export type Task = { class_path?: string; description?: string; group?: string; options?: Values }
export type Library = { tasks: Record<string, Task>; flows: Record<string, FlowDefinition> }
type Step = NonNullable<FlowDefinition['steps']>[string] & { ui_options?: Values }
type Check = NonNullable<FlowDefinition['checks']>[number] & { release_only?: boolean }
/** Only a plan uses these. */
type PlanTask = { name?: string; ui_options?: unknown; checks?: CciCheck[] }
/** `gaps` says what is missing from the steps. `notes` says what was dropped that no flow run uses. */
export type Flow = { definition: FlowDefinition & { plan?: Values }; gaps: string[]; notes: string[] }

/** Thrown inside this module to say why one item cannot convert. */
class Unsupported extends Error {}

/** Converts the tasks and flows of a merged CumulusCI configuration. Nothing here stops at the first problem. */
export class Converter {
  private readonly flows = new Map<string, Flow>()
  private readonly open = new Set<string>()

  /** `own` is what the project's file says. `library` holds the tasks and flows Nimba has without a project. `sources` are the ones that converted. */
  constructor(private readonly all: CciConfig, private readonly own: CciConfig, private readonly library: Library,
    private readonly sources: ReadonlySet<string> = new Set(), private readonly comments?: Map<string, Values>) {}

  /** The task as nimba.yml should define it with what it loses, or why it cannot. */
  task(name: string): { definition: Task; notes: string[] } | string {
    const notes: string[] = []
    const definition = attempt(() => this.convertTask(name, notes))
    return typeof definition === 'string' ? definition : { definition, notes }
  }

  private convertTask(name: string, notes: string[] = []): Task {
    const task = this.all.tasks?.[name]
    if (!task) throw new Unsupported('cumulusci.yml gives it no settings')
    const classPath = this.classOf(name)
    const row = rowFor(classPath)
    const inherits = this.library.tasks[name]?.class_path === row.task
    const own = this.own.tasks?.[name]
    const moved = this.movedOptions(name)
    const options = Object.entries(task.options ?? {}).filter(([option]) => !inherits || Object.hasOwn(own?.options ?? {}, option) || moved.includes(option))
    if (options.some(([, value]) => isReturnValue(value))) throw new Unsupported('its options read the result of another task')
    const defaults = inherits ? [] : Object.entries(this.projectOptions(row.task)).filter(([option]) => !task.options?.[option])
    const { description, group } = inherits ? own ?? {} : task
    const converted = { ...this.options(classPath, Object.fromEntries(options), notes), ...Object.fromEntries(defaults) }
    return {
      ...!inherits && { class_path: row.task }, ...description && { description }, ...group && { group },
      ...Object.keys(converted).length && { options: converted },
    }
  }

  /** The built-in tasks that work on `src`, when the project keeps its package in another folder. */
  movedTasks(): string[] {
    return Object.keys(this.library.tasks).filter(name => this.movedOptions(name).length)
  }

  private movedOptions(name: string): string[] {
    const { package: settings, source_format } = this.all.project ?? {}
    if (source_format === 'sfdx' || !isValues(settings) || !settings.directory || settings.directory === 'src') return []
    return Object.entries(this.library.tasks[name]?.options ?? {}).filter(([option, value]) => typeof value === 'string' && /^src\b/.test(value)
      && String(this.all.tasks?.[name]?.options?.[option]).startsWith('$project_config.mdapi_package_path')).map(([option]) => option)
  }

  /**
   * CumulusCI's classes fall back to settings of the project, such as its namespace. In Nimba the library's tasks
   * say so, for each class. Where they leave an option out or differ on it, `projectFallbacks` decides.
   */
  private projectOptions(classPath: string): Values {
    const tasks = Object.values(this.library.tasks).filter(task => task.class_path === classPath).map(task => task.options ?? {})
    const agreed = Object.fromEntries(tasks.flatMap(options => Object.entries(options)).filter(([option, value]) =>
      typeof value === 'string' && value.startsWith('${project.') && tasks.every(options => options[option] === value)))
    const { optionsSchema = {} } = declared(classPath)
    return { ...agreed, ...Object.fromEntries(Object.entries(projectFallbacks[classPath] ?? {}).filter(([option]) => Object.hasOwn(optionsSchema, option))) }
  }

  /** Whether another repository has the task or flow. The import cannot see into it. */
  private isForeign(name: string): boolean {
    if (!name.includes(':')) return false
    const source = name.slice(0, name.indexOf(':'))
    if (!this.sources.has(source)) throw new Unsupported(`nimba.yml has no source ${source}`)
    return true
  }

  /** A task the project does not mention comes from the library, so it has to be there. */
  private requireTask(name: string) {
    if (this.isForeign(name)) return
    if (Object.hasOwn(this.own.tasks ?? {}, name)) this.convertTask(name)
    else if (!Object.hasOwn(this.all.tasks ?? {}, name)) throw new Unsupported('no task has this name in cumulusci.yml')
    else if (Object.hasOwn(replacedByCommands, this.classOf(name))) throw new Unsupported(replacedByCommands[this.classOf(name)]!)
    else if (!Object.hasOwn(this.library.tasks, name)) throw new Unsupported('Nimba does not have this standard task yet')
  }

  private classOf(name: string): string {
    return this.all.tasks?.[name]?.class_path ?? ''
  }

  /** The options for a task. Those for a task of another repository stay as they are, and are checked when it runs. */
  private optionsFor(task: string, options: Values, notes: string[], where: string): Values {
    if (this.isForeign(task)) return this.value(options) as Values
    const lost: string[] = []
    const converted = this.options(this.classOf(task), options, lost)
    notes.push(...lost.map(reason => `${where} ${reason}`))
    return converted
  }

  /** `lost` gets the reason for each option that is left out without a loss. */
  private options(classPath: string, options: Values, lost: string[]): Values {
    const { task, options: names, refused = {} } = rowFor(classPath)
    for (const [option, reason] of Object.entries(refused)) if (Object.hasOwn(options, option)) throw new Unsupported(`${task} does not take ${option}: ${reason}`)
    const supported = names ?? declared(task).optionsSchema ?? {}
    const newNames = { ...names, ...renamedOptions[task] }
    const others = Object.keys(options).filter(option => !Object.hasOwn(supported, option) && !Object.hasOwn(newNames, option))
    const missing = others.filter(option => missingOptions[task]?.includes(option))
    if (missing.length) throw new Unsupported(`${task} has no option ${missing.join(', ')}`)
    lost.push(...others.map(option => `loses ${option}, ${replacedOptions[task]?.[option] ?? 'because CumulusCI does not know this option of the task'}`))
    // CumulusCI lets the old name of an option win over the new one.
    const kept = Object.entries(options).filter(([option]) => !others.includes(option)).sort(([a], [b]) => Number(Object.hasOwn(newNames, a)) - Number(Object.hasOwn(newNames, b)))
    return Object.fromEntries(kept.map(([option, value]) => {
      const name = newNames[option] ?? option
      return [name, fitted(this.value(value), name, declared(task).optionsSchema?.[name])]
    }))
  }

  /** `$project_config.project__package__namespace` becomes `${project.package.namespace}`. */
  private value(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => this.value(item))
    if (isValues(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.value(item)]))
    if (typeof value !== 'string') return value
    return value.replace(/\$project_config\.(\w+)/g, (text, field: string) => {
      if (field === 'unpackaged_path') return '${project.unpackaged_directory}'
      if (packagePaths.includes(field)) {
        if (this.all.project?.source_format !== 'sfdx') return packageDirectory
        if (field === 'mdapi_package_path') return 'src'
        // Without a path, a task takes the default package directory in sfdx-project.json.
        if (text === value) return packageDirectory
        throw new Unsupported(`${text} is part of a longer value, and sfdx-project.json says what it is`)
      }
      const [root, ...path] = field.split('__')
      // A standard setting such as the package name exists before a project gives it a value.
      const parent = path.length > 1 ? lookup(this.all.project ?? {}, path.slice(0, -1)) : this.all.project
      if (root !== 'project' || !isValues(parent) || !Object.hasOwn(parent, path.at(-1) ?? '')) throw new Unsupported(`${text} has no value in Nimba`)
      return `\${project.${path.join('.')}}`
    })
  }

  flow(name: string): Flow {
    const done = this.flows.get(name)
    if (done) return done
    // Nimba's own version of a standard flow needs no conversion, unless the project changes the flow.
    if (Object.hasOwn(this.library.flows, name) && !Object.hasOwn(this.own.flows ?? {}, name)) {
      return this.libraryFlow(name, this.library.flows[name]!)
    }
    this.open.add(name)
    const flow = this.convertFlow(name, this.all.flows?.[name] ?? {})
    this.open.delete(name)
    this.flows.set(name, flow)
    return flow
  }

  private libraryFlow(name: string, definition: FlowDefinition): Flow {
    const gaps: string[] = []
    const steps = { ...definition.steps }
    const omitted: Values = {}
    for (const [number, step] of Object.entries(steps)) {
      if (!this.comments || !step.task || !Object.hasOwn(this.own.tasks ?? {}, step.task)) continue
      const task = this.task(step.task)
      if (typeof task !== 'string') continue
      gaps.push(`step ${number} (${step.task}): ${task}`)
      omitted[number] = step
      delete steps[number]
    }
    if (gaps.length) this.comments?.set(name, omitted)
    return { definition: { ...definition, steps }, gaps, notes: [] }
  }

  /** A MetaDeploy plan as a flow, which `nimba publisher publish` can release. */
  plan(name: string, plan: CciPlan): Flow {
    const { definition, gaps, notes } = this.convertFlow(name, { steps: plan.steps, description: plan.description ?? plan.title }, plan.checks ?? [])
    const { values, lost } = planSettings({ title: name, ...plan })
    if (lost.length) notes.push(`it loses ${lost.join(', ')}, which a Nimba release does not have`)
    return { gaps, notes, definition: { ...definition, plan: values } }
  }

  /** What a plan shows of the tasks a step runs. A step says more than the flow around it, and that says more than the task. */
  private shown(step: CciStep, number: string, isPlan: boolean, notes: string[]): Values | undefined {
    const said = isValues(step.ui_options) ? step.ui_options : {}
    const ofTask = (name: string): Values => {
      const { name: title, ui_options } = (isPlan ? this.all.tasks?.[name] ?? {} : {}) as PlanTask
      return { ...title && { name: title }, ...isValues(ui_options) && ui_options }
    }
    const direct = new Set(stepsOf(this.all.flows?.[step.flow ?? '']).map(([, { task }]) => task))
    const { values, lost } = uiOptions(step.task !== undefined ? { ...ofTask(step.task), ...said }
      : Object.fromEntries(this.stepsInside(step.flow!).flatMap(({ task }) => task === undefined ? []
        : [[task, { ...ofTask(task), ...direct.has(task) && isValues(said[task]) && said[task] }]])))
    if (step.task === undefined) lost.push(...Object.keys(said).filter(name => !direct.has(name)))
    if (lost.length) notes.push(`step ${number} loses ${lost.join(', ')} from its ui_options`)
    if (!Object.keys(values).length) return undefined
    // A step in a nested flow gets no name here, because it would hide the one that a plan gives it.
    const named = !isPlan || step.task === undefined || values.name !== undefined || namesItself(rowFor(this.classOf(step.task)).task)
    return named ? values : { name: step.task, ...values }
  }

  /** The task steps of a flow and of the flows inside it. */
  private stepsInside(flow: string): CciStep[] {
    return stepsOf(this.all.flows?.[flow]).flatMap(([, step]) => step.flow !== undefined && step.flow !== 'None' ? this.stepsInside(step.flow) : [step])
  }

  /** What a step says to check before an install: the checks of its task, and then those of the step. */
  private ownChecks(step: CciStep): CciCheck[] {
    return [...(this.all.tasks?.[step.task ?? ''] as PlanTask | undefined)?.checks ?? [], ...step.checks ?? []]
  }

  /**
   * The checks on a plan's step. The project's own flows keep theirs on their steps, so here those can only be missing.
   * Nimba's own version of a standard flow has no place for a check. All checks run before the first step, so one that
   * does not leave out a step can stand on the flow.
   */
  private planChecksOf(step: CciStep, number: string, missing: Map<string, string[]>): Check[] {
    const lifted: CciCheck[] = []
    const visit = (flow: string) => {
      const mine = Object.hasOwn(this.own.flows ?? {}, flow)
      for (const [, inner] of stepsOf(this.all.flows?.[flow])) {
        if (inner.flow !== undefined && inner.flow !== 'None') visit(inner.flow)
        else if (mine) this.checks(this.ownChecks(inner), number, missing)
        else lifted.push(...this.ownChecks(inner))
      }
    }
    if (step.flow !== undefined) visit(step.flow)
    const liftable = ({ action }: CciCheck) => action === 'error' || action === 'warn'
    for (const { when } of lifted.filter(check => !liftable(check))) {
      missing.set(`the check "${when}": it is about one step of a standard flow in ${step.flow}. Define that flow in nimba.yml, and put the check on the step`, [number])
    }
    return this.checks([...this.ownChecks(step), ...lifted.filter(liftable)], number, missing)
  }

  /** The checks on a step of a flow that is no plan. They count in the releases that hold the flow, and one that cannot convert stops those. */
  private releaseChecksOf(step: CciStep, number: string, notes: string[]): Check[] {
    if (step.task === undefined || step.task === 'None') return []
    const missing = new Map<string, string[]>()
    const checks = this.checks(this.ownChecks(step), number, missing)
    const lost = [...missing.keys()].map((what): Check => {
      notes.push(`step ${number} loses ${what}. The flow runs as before, but no release can hold it`)
      return { when: true, action: 'error', message: `The import left out ${what}. Add it, then remove this one.` }
    })
    return [...lost, ...checks].map(check => ({ ...check, release_only: true }))
  }

  /** `planChecks` is set for a plan, whose steps also say what a customer sees. */
  private convertFlow(name: string, flow: CciFlow, planChecks?: CciCheck[]): Flow {
    /** The steps with each problem, so a problem that many steps share is told once. */
    const missing = new Map<string, string[]>()
    const [notes, steps]: [string[], Record<string, Step>] = [[], {}]
    const omitted: Values = {}
    const isPlan = planChecks !== undefined
    const equivalent = (number: string) => isPlan ? undefined : this.standardStep(name, number)
    const missingChecks = new Map<string, string[]>()
    const checks = this.checks(planChecks ?? [], '', missingChecks)
    const rows = stepsOf(flow).filter(([number]) => equivalent(number) !== null)
    const numbers = numbering(rows.map(([number]) => number))
    if (rows.some(([number]) => numbers.get(number) !== number)) {
      notes.push(`its steps are renumbered (${rows.map(([number]) => `${number} is now ${numbers.get(number)}`).join(', ')})`)
    }
    if (!rows.length) missing.set('every step, because it has none', [])
    for (const [index, [number, step]] of rows.entries()) {
      const converted = attempt(() => {
        const standard = equivalent(number)
        if (standard?.task && this.comments && Object.hasOwn(this.own.tasks ?? {}, standard.task)) this.requireTask(standard.task)
        return standard ?? this.step(step, rows.slice(0, index), numbers, notes)
      })
      if (typeof converted !== 'string') {
        const own = isPlan ? this.planChecksOf(step, number, missingChecks) : this.releaseChecksOf(step, number, notes)
        const shown = equivalent(number) || converted.task === 'None' ? undefined : this.shown(step, number, isPlan, notes)
        steps[numbers.get(number)!] = { ...converted, ...own.length && { checks: own }, ...shown && { ui_options: shown } }
      } else omitted[numbers.get(number)!] = step
      const gap = typeof converted === 'string' ? converted : converted.flow && this.nestedGap(converted.flow)
      if (gap) {
        const what = `(${step.task ?? step.flow}): ${gap}`
        missing.set(what, [...missing.get(what) ?? [], number])
      }
      const ignored = Object.keys(step).filter(key => !['task', 'flow', 'options', 'when', 'ignore_failure', 'ui_options', ...isPlan || step.task !== undefined ? ['checks'] : []].includes(key))
      if (ignored.length) notes.push(`step ${number} loses ${ignored.join(' and ')}, which CumulusCI does not read there`)
    }
    const { description } = flow
    const gaps = [...missingChecks, ...missing].map(([what, at]) => at.length ? `step ${at.join(', ')} ${what}` : what)
    if (Object.keys(omitted).length) this.comments?.set(name, omitted)
    const stop = this.comments ? missingChecks.size > 0 : gaps.length > 0
    const message = `The flow ${name} is incomplete. The import left out: ${gaps.join('; ')}. Add what is missing, then remove this check.`
    if (stop) checks.unshift({ when: true, action: 'error', message })
    return { gaps, notes, definition: { ...description && { description }, ...checks.length && { checks }, steps } }
  }

  /** A check that cannot convert is a gap, because the install would go ahead without it. */
  private checks(checks: CciCheck[], step: string, missing: Map<string, string[]>): Check[] {
    return checks.flatMap(({ when = true, action, message = '' }) => {
      const converted = attempt((): Check => {
        const known = CheckSchema.shape.action.safeParse(action)
        if (!known.success) throw new Unsupported(`Nimba has no action ${action}`)
        return { when: this.condition(when), action: known.data as Check['action'], message }
      })
      if (typeof converted !== 'string') return converted
      missing.set(`the check "${when}": ${converted}`, step ? [step] : [])
      return []
    })
  }

  /** Refuses a condition that Nimba cannot decide, or that calls a task Nimba does not have or cannot ask. */
  private condition<When extends string | boolean>(when: When): When {
    if (typeof when !== 'string') return when
    for (const { task } of parseCondition(when).calls.values()) {
      this.requireTask(task)
      if (!Object.hasOwn(declared(rowFor(this.classOf(task)).task).outputs ?? {}, 'result')) throw new Unsupported(`${task} gives no answer to a condition`)
    }
    return when
  }

  /** Nimba's version of a step the project leaves alone. Null when another step does its work. */
  private standardStep(flow: string, number: string): Step | null | undefined {
    if (Object.hasOwn(this.own.flows?.[flow]?.steps ?? {}, number)) return undefined
    const equivalent = standardSteps[flow]?.[number]
    if (!equivalent) return equivalent === null ? null : undefined
    return this.library.flows[flow]!.steps![equivalent]
  }

  /** A missing step also makes every flow that calls it incomplete. */
  private nestedGap(name: string): string | undefined {
    return !this.isForeign(name) && this.flow(name).gaps.length ? 'it is an incomplete flow' : undefined
  }

  private step(step: CciStep, before: [string, CciStep][], numbers: ReadonlyMap<string, string>, notes: string[]): Step {
    if (step.task === 'None' || step.flow === 'None') return { task: 'None' }
    const { task, flow, when, ignore_failure } = step
    const options = step.options ?? {}
    const shared = { ...ignore_failure !== undefined && { ignore_failure } }
    if (flow !== undefined) return { flow, ...this.flowOptions(flow, options, when, notes), ...shared }
    if (task === undefined) throw new Unsupported('it names no task or flow')
    this.requireTask(task)
    if (when !== undefined) this.condition(when)
    if (this.isForeign(task) && /project_config\./.test(JSON.stringify([when, options]))) {
      notes.push(`${task} gets the settings of this project, where CumulusCI reads project_config from the repository of the task`)
    }
    const own = Object.entries(options)
    const converted = this.optionsFor(task, Object.fromEntries(own.map(([option, value]) =>
      [option, isReturnValue(value) ? this.returnValue(value, before, numbers) : value])), notes, `a step with ${task}`)
    return { task, ...own.length && { options: converted }, ...when !== undefined && { when }, ...shared }
  }

  /** CumulusCI gives these options only to the nested flow's own task steps, and never reads `when` here. */
  private flowOptions(flow: string, options: Values, when: CciStep['when'], notes: string[]): Pick<Step, 'options'> {
    if (this.open.has(flow)) throw new Unsupported('the flow would run itself')
    const foreign = this.isForeign(flow)
    if (!foreign && !Object.hasOwn(this.all.flows ?? {}, flow)) throw new Unsupported('no flow has this name in cumulusci.yml')
    if (this.comments && !foreign && !Object.keys(this.flow(flow).definition.steps).length) throw new Unsupported('it is an incomplete flow with no converted steps')
    if (when !== undefined) notes.push(`the condition on ${flow} is gone, because CumulusCI ignores a condition on a flow step`)
    if (foreign) return this.foreignFlowOptions(flow, options, notes)
    const direct = new Set(stepsOf(this.all.flows![flow]).map(([, { task }]) => task))
    const converted: Values = {}
    for (const [task, values] of Object.entries(options)) {
      if (!direct.has(task) || !isValues(values)) {
        notes.push(`the options for ${task} are gone, because CumulusCI ignores them: ${flow} has no such step`)
        continue
      }
      if (this.runsDeeper(flow, task)) throw new Unsupported(`Nimba would also give its options to ${task} in the flows inside ${flow}`)
      if (Object.values(values).some(isReturnValue)) throw new Unsupported('its options read the result of a step outside the nested flow')
      converted[task] = this.optionsFor(task, values, notes, `the step with ${flow}, for ${task},`)
    }
    return Object.keys(converted).length ? { options: converted } : {}
  }

  /** CumulusCI names a task here as its own repository does. flowkit names it as this project does, with the source before it. */
  private foreignFlowOptions(flow: string, options: Values, notes: string[]): Pick<Step, 'options'> {
    const source = flow.slice(0, flow.indexOf(':'))
    const given = Object.entries(options).filter((entry): entry is [string, Values] => isValues(entry[1]))
    if (!given.length) return {}
    if (given.some(([, values]) => Object.values(values).some(isReturnValue))) throw new Unsupported('its options read the result of a step outside the nested flow')
    notes.push(`the options for ${given.map(([task]) => task).join(', ')} also reach the flows inside ${flow}, which CumulusCI does not do`)
    return { options: Object.fromEntries(given.map(([task, values]) => [`${source}:${task}`, this.value(values)])) }
  }

  /** Whether a flow nested inside `flow` runs the task. */
  private runsDeeper(flow: string, task: string): boolean {
    const steps = (name: string) => Object.values(this.flow(name).definition.steps)
    return steps(flow).some(({ flow: nested }) => nested !== undefined && !this.isForeign(nested)
      && (steps(nested).some(step => step.task === task) || this.runsDeeper(nested, task)))
  }

  /** `^^task.value` becomes `${steps.1.value}`, for the first earlier step that runs the task. */
  private returnValue(reference: string, before: [string, CciStep][], numbers: ReadonlyMap<string, string>): string {
    const [, name, output] = /^\^\^(.+)\.(\w+)$/.exec(reference) ?? []
    const source = before.find(([, { task }]) => task === name)
    if (!name || !output || !source) throw new Unsupported(`${reference} does not name an earlier task step of this flow`)
    this.requireTask(name)
    if (!this.isForeign(name) && !Object.hasOwn(declared(rowFor(this.classOf(name)).task).outputs ?? {}, output)) throw new Unsupported(`the Nimba task ${name} does not return ${output}`)
    return `\${steps.${numbers.get(source[0])}.${output}}`
  }
}

/** Whether a release names the steps of this task for customers without being told. */
const namesItself = (task: string) => freezable(builtInTasks[task]!) !== undefined || installable(builtInTasks[task]!)?.title !== undefined

/** CumulusCI tasks whose work is a command in Nimba, and what to run instead. */
const replacedByCommands: Record<string, string> = {
  'cumulusci.tasks.metadeploy.Publish': 'Nimba publishes to its own website and not to MetaDeploy. Each plan is now a flow, so run '
    + '"nimba publisher publish <flow> --version <version> --out <folder>", then "nimba-publisher add-release <product> <folder>"',
}

/** Options that have another name in Nimba. */
const renamedOptions: Record<string, Record<string, string>> = { 'nimba.InstallPackage': { activateRSS: 'activate_remote_site_settings' } }

const asksThroughPolicy = 'because Nimba asks before the first change to an org whose "writes" rule in nimba.yml is confirm'
/** Options whose work Nimba does in another way, and how. */
const replacedOptions: Record<string, Record<string, string>> = {
  'nimba.InstallPackage': { interactive: asksThroughPolicy },
  'nimba.Query': { object: 'because the query itself names the object' },
  'nimba.UpdateDependencies': { interactive: asksThroughPolicy },
}

/** CumulusCI's names for the folder with the source of the package. The import writes it as `package.directory`. */
const packagePaths = ['mdapi_package_path', 'package_source_path', 'default_package_path']
const packageDirectory = '${project.package.directory}'

/** Project settings that CumulusCI's classes read by themselves, where Nimba's library tasks of the class do not all have them. */
const projectFallbacks: Record<string, Values> = {
  'nimba.MergeBranch': { source_branch: '${project.git.default_branch}' },
  'nimba.RetrieveReportsAndDashboards': { api_version: '${project.package.api_version}' },
  'nimba.RunApex': { namespace_inject: '${project.package.namespace}' },
}

/** A value in the type that the Nimba task wants. CumulusCI's classes read the text "95" as a number and the number 1.0 as text, and some ignore case. */
function fitted(value: unknown, option: string, { type, enum: allowed }: OptionSpecs[string] = {}): unknown {
  const types = [type ?? []].flat()
  if (typeof value === 'number' && types.includes('string') && !types.includes('number') && !types.includes('integer')) {
    // YAML reads 1.0 as the number 1, and a version needs the text 1.0.
    return option === 'version' && Number.isInteger(value) ? value.toFixed(1) : String(value)
  }
  if (typeof value !== 'string' || value.includes('${')) return value
  if (allowed && !allowed.includes(value)) return allowed.find(choice => String(choice).toLowerCase() === value.toLowerCase()) ?? value
  // An option that also takes text, such as 75%, still wants a number where it can have one.
  if (types[0] === 'string') return value
  if (types.includes('boolean') && /^(yes|y|true|on|1|no|n|false|off|0)$/i.test(value)) return /^(yes|y|true|on|1)$/i.test(value)
  return (types.includes('number') || types.includes('integer')) && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value
}

/** The options and outputs a built-in task declares. */
const declared = (task: string) => builtInTasks[task] as Pick<typeof BaseTask, 'optionsSchema' | 'outputs'>

const isReturnValue = (value: unknown): value is string => typeof value === 'string' && value.startsWith('^^')

function rowFor(classPath: string) {
  const row = Object.hasOwn(classes, classPath) ? classes[classPath] : undefined
  if (row) return row
  if (Object.hasOwn(replacedByCommands, classPath)) throw new Unsupported(replacedByCommands[classPath]!)
  throw new Unsupported(classPath.startsWith('cumulusci.') ? `Nimba has no task for ${classPath} yet` : `${classPath || 'it'} is a Python task of this project`)
}

/** flowkit accepts only whole step numbers. A flow that uses others is numbered from 1. */
function numbering(numbers: string[]): Map<string, string> {
  const whole = numbers.every(number => /^(0|[1-9]\d*)$/.test(number))
  return new Map(numbers.map((number, index) => [number, whole ? number : String(index + 1)]))
}

/** The result, or the reason it is unsupported. */
function attempt<T>(convert: () => T): T | string {
  try {
    return convert()
  } catch (error) {
    if (error instanceof Unsupported || error instanceof NimbaError) return (error as Error).message
    throw error
  }
}
