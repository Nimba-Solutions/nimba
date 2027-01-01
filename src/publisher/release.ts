import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { resolveReferences, type FlowRunner, type LoadedSource, type Logger, type TaskRegistry } from '@db-lyon/flowkit'
import { z } from 'zod'
import { parseCondition } from '../conditions/condition.js'
import { branchField, projectFields } from '../conditions/evaluate.js'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { isOrgCheck } from '../tasks/checks.js'
import { builtInTasks } from '../tasks/index.js'
import { freezable, installable } from '../tasks/installable.js'
import { covers } from './log.js'
import { CheckSchema, FailureSchema, isOptions, notPublishable, openFlow, PlanSchema, repeatedHook, UiOptionsSchema, type Failure, type Flow } from './steps.js'

const StepSchema = z.strictObject({
  /**
   * The step's place in the flow, as in `2/1` for step 1 of the flow that step 2 runs. The steps of a
   * hook are under its name, as in `on_start/1` and `2/finally/1`.
   */
  path: z.string(),
  name: z.string(),
  classPath: z.string(),
  options: z.record(z.string(), z.unknown()),
  ui_options: UiOptionsSchema.optional(),
  /** The entry in `sources` whose files the step uses, instead of the project's own. */
  source: z.string().optional(),
})
const SourceSchema = z.strictObject({
  /** Where the files are inside `files/`. */
  folder: z.string(),
  /** The repository and the commit they came from. A source on the publisher's disk has neither. */
  url: z.string().optional(),
  commit: z.string().optional(),
})
const ReleaseSchema = z.strictObject({
  format: z.literal(1),
  name: z.string().min(1),
  version: z.string().min(1),
  plan: PlanSchema.optional(),
  steps: z.array(StepSchema).min(1),
  /** What happens when a step or nested flow fails, by path. Without an entry, the install stops. */
  failures: z.record(z.string(), FailureSchema).optional(),
  /** The other repositories whose tasks and flows the release holds, by their names in the project. */
  sources: z.record(z.string(), SourceSchema).optional(),
  /** The `when` of each step and nested flow that has one, by path. */
  conditions: z.record(z.string(), z.string()).default({}),
  checks: z.array(CheckSchema).default([]),
  /** The project settings that the conditions and checks read, by field. */
  project: z.record(z.string(), z.unknown()).default({}),
  /** The checks that the conditions call, by the name each call has in its condition. */
  calls: z.record(z.string(), z.strictObject({ classPath: z.string(), options: z.record(z.string(), z.unknown()) })).default({}),
  /** The SHA-256 of each file in `files/`, by path. */
  files: z.record(z.string(), z.string()),
})
export type ReleaseStep = z.infer<typeof StepSchema>
type ReleaseCalls = z.infer<typeof ReleaseSchema>['calls']
export type Release = z.infer<typeof ReleaseSchema> & { digest: string; directory: string }

const manifest = 'release.json'
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Freeze a flow into a folder that installs the same steps and files every time. */
export async function publish(input: {
  flow: string; version: string; projectDir: string; directory: string; project: Record<string, unknown>
  flows: Record<string, Flow>; sources: Record<string, LoadedSource>; runner: FlowRunner; registry: TaskRegistry; logger: Logger
  devHub: () => Promise<Org>
}): Promise<Release> {
  const { directory } = input
  if (await exists(directory)) throw new NimbaError('RELEASE_EXISTS', `${directory} already exists. A release never changes.`)
  await mkdir(join(directory, 'files'), { recursive: true })
  try {
    await write(input)
  } catch (error) {
    await rm(directory, { recursive: true })
    throw error
  }
  return openRelease(directory)
}

async function write({ flow, version, projectDir, directory, project, flows, sources, runner, registry, logger, devHub }: Parameters<typeof publish>[0]) {
  const filesDir = join(directory, 'files')
  const opened = openFlow(flow, flows, runner)
  const { conditions, failures, checks } = opened
  const texts = [...Object.values(conditions), ...checks.map(check => check.when)]
  const fields = await frozenFields(texts, project, projectDir)
  const own = new Origin(projectDir, '')
  const calls = await frozenCalls(texts, { project, runner, registry, logger }, own)
  const steps: ReleaseStep[] = []
  const origins = new Map([['', own]])
  for (const { path, name, options, ui } of opened.steps) {
    const about = await runner.describeTask(name)
    const Task = await registry.resolve(about.class_path)
    // A customer's install has only Nimba's own code.
    const classPath = Object.keys(builtInTasks).find(key => builtInTasks[key] === Task)
    const [task, freezer] = [installable(Task), freezable(Task)]
    if (!classPath || !task && !freezer) throw notPublishable(path, name, 'cannot run in a customer org')
    const written = { ...about.options, ...options }
    if (/\$\{(?!project\.)/.test(JSON.stringify(written))) throw notPublishable(path, name, 'refers to a value that only a run has, such as the result of a step')
    // Every install uses the project settings as they are now.
    const resolved = resolveReferences(written, { steps: [], namespaces: { project } })
    const source = registry.scopeOf(name)
    if (!origins.has(source)) origins.set(source, new Origin(sources[source]!.root, `.sources/${origins.size}`))
    const origin = origins.get(source)!
    const from = source ? { source } : {}
    const add = (files: string[]) => origin.add(files, () => notPublishable(path, name, 'needs a file outside the project'))
    if (freezer) {
      const made = await freezer.freeze(resolved, { projectDir: origin.projectDir, filesDir: join(filesDir, origin.folder), folder: `dependencies/${path}`, logger, devHub })
      const { name: _, ...shared } = ofStep(ui)
      const unknown = Object.keys(ui).filter(key => isOptions(ui[key]) && !made.some(step => step.key === key))
      if (unknown.length) logger.warn(`Step ${path} (${name}) has ui_options for ${unknown.join(', ')}, and no step of that name.`)
      for (const [index, { key, files = [], name: title, kind, ...step }] of made.entries()) {
        add(files)
        const own = isOptions(ui[key]) ? ofStep(ui[key]) : {}
        steps.push({ ...step, ...from, name, path: `${path}/${index + 1}`, ui_options: UiOptionsSchema.parse({ kind, name: title, ...shared, ...own }) })
      }
      continue
    }
    if (Object.values(ui).some(isOptions)) throw notPublishable(path, name, 'has ui_options under a name, and it is only one step')
    const { pin, files, kind = 'other', title } = task!
    const frozen = await pin?.(resolved, origin.projectDir, logger) ?? resolved
    add(await files(frozen, origin.projectDir))
    const shown = Object.keys(ui).length || title ? UiOptionsSchema.parse({ kind, name: title?.(frozen, project) ?? name, ...ui }) : undefined
    steps.push({ path, name, classPath, options: frozen, ...from, ...shown && { ui_options: shown } })
  }
  for (const step of steps) refuseUnsafeRepeat(step, failures)
  for (const origin of origins.values()) await origin.copy(filesDir)
  const frozenSources = Object.fromEntries([...origins].flatMap(([name, { folder }]) => name ? [[name, { folder, ...provenance(sources[name]!) }]] : []))
  const release = ReleaseSchema.parse({
    format: 1, name: flow, version, plan: flows[flow]!.plan, steps, conditions, checks, project: fields, calls, files: await digests(filesDir),
    ...Object.keys(failures).length && { failures }, ...Object.keys(frozenSources).length && { sources: frozenSources },
  })
  await writeFile(join(directory, manifest), JSON.stringify(release, null, 2) + '\n')
}

/** The project, or a repository it uses, and which of its files the release needs. */
class Origin {
  private readonly paths = new Set<string>()

  constructor(readonly projectDir: string, readonly folder: string) {}

  add(files: string[], outside: () => Error) {
    if (files.some(file => isAbsolute(file) || normalize(file).split(sep)[0] === '..')) throw outside()
    files.forEach(file => this.paths.add(file))
  }

  async copy(filesDir: string) {
    if (await exists(join(this.projectDir, 'sfdx-project.json'))) this.paths.add('sfdx-project.json')
    for (const path of this.paths) await cp(join(this.projectDir, path), join(filesDir, this.folder, path), { recursive: true })
  }
}

/** Where a source came from, without the secrets that its address may hold. */
function provenance({ origin, commit }: LoadedSource): { url?: string; commit?: string } {
  if (origin.kind !== 'git') return {}
  if (!URL.canParse(origin.url)) return { url: origin.url, commit }
  const url = new URL(origin.url)
  url.username = url.password = url.search = ''
  return { ...url.protocol !== 'file:' && { url: url.href }, commit }
}

/** What `ui_options` say about the step itself, without what they say about the steps it becomes. */
const ofStep = (ui: Record<string, unknown>) => Object.fromEntries(Object.entries(ui).filter(([, value]) => !isOptions(value)))

/** A retry and some hooks run a step again without looking at what it did to the org before. */
function refuseUnsafeRepeat({ path, name, classPath }: ReleaseStep, failures: Record<string, Failure>) {
  if (installable(builtInTasks[classPath]!)!.repeatable) return
  if (Object.entries(failures).some(([at, { retries }]) => retries && covers(at, path))) {
    throw notPublishable(path, name, 'cannot have retries, on the step or on a flow around it, because running the task twice could change the org twice')
  }
  const hook = path.split('/').find(repeatedHook)
  if (hook) {
    throw notPublishable(path, name, `cannot be in ${hook}, because an install that continues after a failure runs ${hook} again, and running the task twice could change the org twice`)
  }
}

/** The folder that a step's tasks see as their project. */
export const filesOf = ({ directory, sources }: Release, source?: string) => join(directory, 'files', source === undefined ? '' : sources![source]!.folder)

/** Where the installs of a release keep their logs and notes. */
export const installsDir = (release: Release) => join(release.directory, 'installs')

/** The steps that an admin may leave out. `byCheck` holds the paths that a check made optional in the org. */
export const optionalSteps = ({ steps }: Release, byCheck: string[]) => steps
  .filter(({ path, ui_options }) => ui_options && ui_options.status !== 'required' || byCheck.some(at => covers(at, path))).map(step => step.path)

/** Whether a customer can tell what the step does. The name of a task says nothing to them. */
export const isNamed = ({ name, ui_options }: ReleaseStep) => ui_options !== undefined && ui_options.name !== name

/** The project settings that conditions read, as they are now. */
async function frozenFields(conditions: string[], project: Record<string, unknown>, projectDir: string): Promise<Record<string, unknown>> {
  const fields = Object.assign({}, ...await Promise.all(conditions.map(text => projectFields(text, project, projectDir))))
  if (branchField in fields) throw new NimbaError('NOT_PUBLISHABLE', 'A condition reads the branch, and a customer has none.')
  return fields
}

/** The checks that conditions call, with their options as they are now. The files they read join those of the project. */
async function frozenCalls(conditions: string[], { project, runner, registry, logger }: Pick<Parameters<typeof publish>[0], 'project' | 'runner' | 'registry' | 'logger'>, origin: Origin): Promise<ReleaseCalls> {
  const calls: ReleaseCalls = {}
  for (const [key, { task, options }] of conditions.flatMap(text => [...parseCondition(text).calls])) {
    const { class_path: classPath, options: configured } = await runner.describeTask(task)
    const Task = await registry.resolve(classPath)
    if (!isOrgCheck(Task) || !Object.hasOwn(builtInTasks, classPath)) {
      throw new NimbaError('NOT_PUBLISHABLE', `A condition calls ${task}, and a release can only hold Nimba's own checks.`)
    }
    const resolved = resolveReferences({ ...configured, ...options }, { steps: [], namespaces: { project } })
    const frozen = await installable(Task)?.pin?.(resolved, origin.projectDir, logger) ?? resolved
    origin.add(await installable(Task)?.files(frozen, origin.projectDir) ?? [],
      () => new NimbaError('NOT_PUBLISHABLE', `A condition calls ${task}, which needs a file outside the project.`))
    calls[key] = { classPath, options: frozen }
  }
  return calls
}

const exists = (path: string) => stat(path).then(() => true, () => false)

/** Read a release, and refuse one whose files differ from what was published. */
export async function openRelease(folder: string): Promise<Release> {
  const directory = resolve(folder)
  const text = await readFile(join(directory, manifest), 'utf8').catch(() => {
    throw new NimbaError('RELEASE_NOT_FOUND', `${directory} holds no release.`)
  })
  const release = ReleaseSchema.parse(JSON.parse(text))
  const found = await digests(join(directory, 'files'))
  const changed = [...new Set([...Object.keys(found), ...Object.keys(release.files)])].filter(path => found[path] !== release.files[path])
  if (changed.length) throw new NimbaError('RELEASE_CHANGED', `The release files are not the published ones: ${changed.join(', ')}.`)
  return { ...release, digest: sha256(text), directory }
}

async function digests(directory: string): Promise<Record<string, string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const paths = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  return Object.fromEntries(await Promise.all(paths.map(async path =>
    [relative(directory, path).replaceAll(sep, '/'), sha256(await readFile(path))] as const)))
}
