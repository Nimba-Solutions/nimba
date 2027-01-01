import { FlowRunner, noopLogger, TaskRegistry, type FlowRunnerHooks, type FlowRunResult, type LoadedSources, type Logger, type TaskResult } from '@db-lyon/flowkit'
import type { RetrySettings, TaskRecovery } from '@db-lyon/flowkit'
import { readOnlyGuard } from '@db-lyon/flowkit/guard'
import { answerOf, conditionEvaluator } from './conditions/evaluate.js'
import { library, loadProject, type LoadedProject, type ProjectConfig } from './config.js'
import { NimbaError } from './errors.js'
import { scratchDefinitions } from './orgs/definitions.js'
import { openDevHub } from './orgs/dev-hub.js'
import { ProjectOrgs, type OrgRun } from './orgs/project-orgs.js'
import { enforce } from './policy.js'
import { publish, type Release } from './publisher/release.js'
import { handDown, runnable } from './publisher/steps.js'
import { defaultPolicy, stopWhenCancelled, throwIfCancelled, writePolicy, type Confirm, type RequestGuard } from './salesforce/guards.js'
import { Org } from './salesforce/org.js'
import type { HttpResponse, OrgRequest } from './salesforce/requests.js'
import { serviceLogin, type ServiceLogin } from './services/project-services.js'
import { provideNimba } from './task-files.js'
import { withDependencies, type ResolutionOptions } from './tasks/dependency-options.js'
import { builtInTasks } from './tasks/index.js'
import { OrgTask, type FlowTask, type NimbaContext } from './tasks/task.js'

export type RunOptions = {
  /** Treat progress callbacks as notifications that cannot veto execution. */
  observe?: boolean
  /** The daemon has admitted the run. Keep this ID to reconnect. */
  onStart?: (id: string) => void
  /** The org to work on: its name in the project, or its alias or username in the Salesforce CLI. */
  org?: string
  /** Asked before the first change to an org whose rule is `confirm`. Without it, the answer is no. */
  confirm?: Confirm
  /** More guards around every Salesforce request, such as a write journal. */
  guards?: readonly RequestGuard[]
  /** The host decides which failures it may diagnose and which tasks it may replay. */
  recovery?: (identity?: Org['identity']) => TaskRecovery | undefined | Promise<TaskRecovery | undefined>
  logger?: Logger
  progress?: FlowRunnerHooks & { connected?(name: string, identity: Org['identity']): void }
  signal?: AbortSignal
}

/** Opens the default Dev Hub of the Salesforce CLI the first time something needs it. */
function defaultDevHub(guards: readonly RequestGuard[]): () => Promise<Org> {
  let hub: Promise<Org> | undefined
  return () => hub ??= openDevHub().then(({ username }) => Org.connect(username, guards))
}

/** Publishing looks up versions in a Dev Hub, and changes nothing there. */
const readOnly = writePolicy({ scratch: 'deny', sandbox: 'deny', production: 'deny' }, async () => false)
const scratchWrites = readOnlyGuard<OrgRequest, HttpResponse>({
  readOnly: request => request.org.kind !== 'scratch',
  mutates: request => request.writes,
  deny: () => new NimbaError('WRITE_DENIED', 'Background runs can change only scratch orgs.'),
})

/** A folder with a nimba.yml, and the tasks and flows it can run. */
export class Project {
  readonly directory: string
  readonly config: ProjectConfig
  readonly orgs: ProjectOrgs
  private readonly sources: LoadedSources<ProjectConfig>

  private readonly repeated: LoadedProject['repeated']

  protected constructor({ directory, sources, repeated }: LoadedProject, private readonly background = false) {
    this.directory = directory
    this.repeated = repeated
    this.sources = sources
    this.config = sources.config
    this.orgs = new ProjectOrgs(directory, scratchDefinitions(directory, this.config.orgs), { setupFlow: flow => this.setupFlow(flow) })
  }

  static async load(folder = process.cwd(), options: { background?: boolean } = {}): Promise<Project> {
    return new Project(await loadProject(folder, 'frozen'), options.background)
  }

  /** The names to show a user. Each source also has the built-in tasks and flows, and those are the same ones again. */
  get listed(): { tasks: string[]; flows: string[] } {
    const names = (kind: 'tasks' | 'flows') => Object.keys(this.config[kind]).filter(name => !this.repeated[kind].has(name))
    return { tasks: names('tasks'), flows: names('flows') }
  }

  /** The flow runner for one run. It connects to the org first, so a bad org name fails before any step. */
  async runner(run: RunOptions = {}): Promise<FlowRunner> {
    const org = run.org === undefined ? undefined : { name: run.org, username: await this.orgs.username(run.org, { ...run, create: !this.background }) }
    return this.runnerIn(org, run)
  }

  /** The login of a service, by attribute: `github`, or one that `services` in nimba.yml defines. Without a name, the default login. */
  service(service: string, name?: string): Promise<ServiceLogin> {
    return serviceLogin(this.config.services, this.directory, service, name)
  }

  private async runnerIn(org: { name: string; username: string } | undefined, { confirm = async () => false, guards = [], logger = noopLogger, signal, progress, recovery }: RunOptions): Promise<FlowRunner> {
    const policy = writePolicy({ ...defaultPolicy, ...this.config.writes }, confirm)
    const all = [stopWhenCancelled(signal), policy, ...guards]
    if (this.background) all.unshift(scratchWrites)
    const context: NimbaContext = {
      projectDir: this.directory, logger, signal, tasksOf: flow => this.flowTasks(runner, flow), devHub: defaultDevHub(all),
      ...this.background && { background: { unscheduleApex: library.tasks.unschedule_apex?.options?.apex } },
      sourceFolder: name => this.sources.sources[this.sources.aliases[name] ?? name]?.root,
      service: (service, name) => this.service(service, name),
      ...org && { orgName: org.name, org: await Org.connect(org.username, all) },
    }
    if (org && context.org) progress?.connected?.(org.name, context.org.identity)
    for (const warning of this.sources.warnings) logger.warn(warning)
    const runner: FlowRunner = new FlowRunner({
      tasks: this.config.tasks, flows: Object.fromEntries(Object.entries(this.config.flows).map(([name, flow]) => [name, runnable(flow)])), agents: this.background ? {} : this.config.agents,
      registry: this.registry(), context, logger, hostDir: this.directory, strictStepReferences: true,
      recovery: await recovery?.(context.org?.identity),
      hooks: { ...progress, beforeStep: async step => {
        throwIfCancelled(signal)
        await progress?.beforeStep?.(step)
      } },
      references: { project: this.config.project }, conditionEvaluator: conditionEvaluator(this.config.project, context, async ({ task, options }) => answerOf(await runner.runTask(task, options), task)),
    })
    return runner
  }

  async runTask(name: string, options: Record<string, unknown> = {}, run: RunOptions = {}, retry?: RetrySettings): Promise<TaskResult> {
    return (await this.runner(await this.withDefaultOrg(run, async () => [name]))).runTask(name, options, retry)
  }

  /** `options` are addressed by task name or step path, as in `{ deploy: { check_only: true } }`. */
  async runFlow(flowName: string, options: Record<string, Record<string, unknown>> = {}, run: RunOptions = {}): Promise<FlowRunResult> {
    return (await this.runner(await this.withDefaultOrg(run, () => this.tasksOf(flowName)))).run({ flowName, params: options, optionsScope: 'step' })
  }

  /** What the project depends on, in the order that it installs, with the versions that a resolution strategy finds. */
  dependencies(strategy: string, logger: Logger = noopLogger): Promise<string[]> {
    const { dependencies, git, ...project } = this.config.project as Pick<ResolutionOptions, 'dependency_resolutions' | 'dependency_pins'> & { dependencies: unknown[]; git: { prefix_feature?: string } }
    const options = {
      resolution_strategy: strategy, prefix_feature: git.prefix_feature, dependency_resolutions: project.dependency_resolutions, dependency_pins: project.dependency_pins,
    }
    return withDependencies(dependencies, options, { projectDir: this.directory, logger, devHub: defaultDevHub([readOnly]) }, async items => items.map(({ label }) => label))
  }

  /** Freeze a flow, with the files it needs, as a release in `directory`. */
  async publish(flow: string, version: string, directory: string, logger: Logger = noopLogger): Promise<Release> {
    return publish({
      flow, version, directory, projectDir: this.directory, project: this.config.project, flows: this.config.flows, sources: this.sources.sources,
      runner: await this.runner(), registry: this.registry(), logger, devHub: defaultDevHub([readOnly]),
    })
  }

  /** Runs a flow in a scratch org that is still being created, so it connects by username and does not look up the name. */
  private setupFlow(flowName: string): (org: { name: string; username: string }, run: OrgRun) => Promise<void> {
    if (!Object.hasOwn(this.config.flows, flowName)) throw new NimbaError('FLOW_NOT_FOUND', `This project has no flow named ${flowName}, which orgs.scratch names as a setup_flow.`)
    return async (org, run) => {
      const { success, error } = await (await this.runnerIn(org, run)).run({ flowName })
      if (!success) throw error ?? new Error(`${flowName} failed.`)
    }
  }

  /** A run that names no org gets the project's default one, but only if a task uses it, because opening it can create it. */
  private async withDefaultOrg(run: RunOptions, tasks: () => Promise<string[]>): Promise<RunOptions> {
    if (run.org !== undefined || this.orgs.default === undefined) return run
    const registry = this.registry()
    const classes = await Promise.all((await tasks()).map(name => registry.resolve(this.config.tasks[name]?.class_path ?? name)))
    return classes.some(task => task.prototype instanceof OrgTask) ? { ...run, org: this.orgs.default } : run
  }

  /** The tasks a flow runs, those of nested flows included. */
  private async tasksOf(flowName: string): Promise<string[]> {
    const plan = await (await this.runner()).run({ flowName, plan: true, expandNestedFlows: true })
    if (!plan.success) throw plan.error
    return plan.steps.filter(step => step.type === 'task' && !step.skipped).map(step => step.name)
  }

  /** The tasks a flow runs, each with its class and the options that it gets. */
  private async flowTasks(runner: FlowRunner, flow: string, inherited: Record<string, Record<string, unknown>> = {}, parents: string[] = []): Promise<FlowTask[]> {
    if (!Object.hasOwn(this.config.flows, flow)) throw new NimbaError('FLOW_NOT_FOUND', `This project has no flow named ${flow}.`)
    if (parents.includes(flow)) throw new NimbaError('INVALID_FLOW', `The flow ${flow} runs itself.`)
    const tasks: FlowTask[] = []
    for (const step of runner.describeFlow(flow).steps) {
      if (step.skipped || step.when === false) continue
      if (step.type === 'flow') tasks.push(...await this.flowTasks(runner, step.name, handDown(inherited, step, String(step.stepNumber)), [...parents, flow]))
      else {
        const { class_path: classPath, options } = await runner.describeTask(step.name)
        tasks.push({ classPath, options: { ...options, ...inherited[step.name], ...step.options } })
      }
    }
    return tasks
  }

  private registry(): TaskRegistry {
    if (this.background) {
      const registry = new TaskRegistry({ registeredOnly: true }).useSources(this.sources)
      for (const name of backgroundTasks) registry.registerClassPath(name, builtInTasks[name]!)
      return registry
    }
    provideNimba()
    const registry = new TaskRegistry({ baseDir: this.directory, beforeDynamic: () => enforce('scripts', this.directory) })
      .registerClassPaths(builtInTasks).useSources(this.sources)
    // A flow from another repository finds the built-in tasks by these names.
    for (const [name, { class_path: classPath }] of Object.entries(library.tasks)) registry.register(name, builtInTasks[classPath!]!)
    return registry
  }
}

// Restrict every lookup, including condition calls, hooks and nested flows.
const backgroundTasks = [
  'nimba.Sleep', 'nimba.LogLine', 'nimba.PassOptionAsResult', 'nimba.PassOptionAsReturnValue',
  'nimba.UpdateDependencies', 'nimba.DeployBundles', 'nimba.Deploy', 'nimba.SnapshotChanges',
  'nimba.RunApex', 'nimba.ProfileGrantAllAccess', 'nimba.LoadSampleData', 'nimba.RunTests',
]
