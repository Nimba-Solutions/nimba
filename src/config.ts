import { join } from 'node:path'
import { deepMerge, EngineConfigSchema, loadConfig, loadRawYaml, loadSources, type LoadedSource, type LoadedSources, type SourceProfile } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from './errors.js'
import { readManifest, standardFlows, standardProject } from './import/index.js'
import { withOwnProject } from './import/project-values.js'
import { OrgsSchema } from './orgs/definitions.js'
import { projectPlugins } from './plugins.js'
import { FlowSchema } from './publisher/steps.js'
import { withGitHubToken } from './services/github.js'
import { ServicesSchema } from './services/project-services.js'
import { builtInTasks } from './tasks/index.js'

const filename = 'nimba.yml'
const writeRule = z.enum(['allow', 'confirm', 'deny'])
const ProjectSchema = EngineConfigSchema.extend({
  plugins: z.array(z.strictObject({ name: z.string(), version: z.string() })).optional(),
  flows: z.record(z.string(), FlowSchema).default({}),
  /** What Nimba may change, by kind of org. */
  writes: z.strictObject({ scratch: writeRule, sandbox: writeRule, production: writeRule }).partial().default({}),
  orgs: OrgsSchema,
  /** The services that the project's own tasks log in to. */
  services: ServicesSchema.default({}),
  /** Settings that a `when` or a `${project.x}` reference reads. */
  project: z.record(z.string(), z.unknown()).default({}),
})
const SourceSchema = ProjectSchema.omit({ plugins: true, writes: true, orgs: true, services: true })
export type ProjectConfig = z.infer<typeof ProjectSchema>
/** `repeated` names the built-in tasks and flows that a source has only because every project has them. */
export type LoadedProject = { directory: string; sources: LoadedSources<ProjectConfig>; repeated: Record<'tasks' | 'flows', Set<string>> }

/** The tasks and flows every project starts with. */
export const library = EngineConfigSchema.parse(loadRawYaml(join(import.meta.dirname, 'library.yml')))

/**
 * Load nimba.yml and the repositories under its `sources:`. `refresh` locks the newest commit of
 * each, which is how a user trusts its code. `frozen` accepts only commits that are already locked.
 */
export async function loadProject(folder: string, lock: 'frozen' | 'refresh'): Promise<LoadedProject> {
  const { config, configDir } = loadConfig({
    filename, schema: ProjectSchema, configDir: folder, envVar: 'NIMBA_ENV', strict: true,
    defaults: { ...library, flows: {}, project: standardProject },
  })
  // A project's flow replaces the built-in one whole. Merged by step number, it would keep conditions and options nobody wrote in it.
  const flows = { ...library.flows, ...standardFlows().flows, ...config.flows }
  const plugins = await projectPlugins(configDir)
  if ((config.plugins?.length ?? 0) !== plugins.length ||
    config.plugins?.some(({ name, version }, i) => plugins[i]?.name !== name || plugins[i]?.version !== version)) {
    throw new NimbaError('PLUGIN_CONFIG', 'Declare plugins in nimba.yml. Environment overrides cannot change the plugin list.')
  }
  // Include executable changes in the client and daemon fingerprints, even at the same version.
  if (config.plugins) config.plugins = plugins.map(({ name, version, integrity }) => ({ name, version, integrity }))
  for (const plugin of plugins) {
    for (const kind of ['tasks', 'flows'] as const) {
      const target = kind === 'tasks' ? config.tasks : flows
      for (const key of Object.keys(plugin[kind])) {
        if (Object.hasOwn(target, key)) throw new NimbaError('PLUGIN_CONFLICT', `${plugin.name} duplicates ${kind} entry ${key}.`)
      }
    }
    Object.assign(config.tasks, plugin.tasks)
    Object.assign(flows, z.record(z.string(), FlowSchema).parse(plugin.flows))
  }
  const repeated = { tasks: new Set<string>(), flows: new Set<string>() }
  try {
    const sources = await loadSources({ ...config, flows }, { configDir, filename, lock, profile: profile(repeated) })
    const { tasks, flows: all } = sources.config
    return { directory: configDir, repeated, sources: { ...sources, config: { ...sources.config, tasks: withBuiltInClasses(tasks), flows: withEarlyStops(all) } } }
  } catch (error) {
    const advice = error instanceof Error && error.message.includes('no manifest at')
      ? 'Nimba reads the file that the source names as its manifest, or nimba.yml without one. A CumulusCI project needs manifest: cumulusci.yml.'
      : lock === 'refresh' ? 'If GitHub refused a private repository, run "nimba service connect github".'
      : 'Run "nimba source update" to trust and lock its newest commit, or "nimba source install" to fetch the locked one with your GitHub token.'
    throw new NimbaError('SOURCE_UNAVAILABLE', `${error instanceof Error ? error.message : error} ${advice}`, { cause: error })
  }
}

/**
 * A source reads as it would in its own folder: with the built-in tasks and flows, and with the settings of its own project.
 * `repeated` gets the names of those tasks and flows that the source does not define itself.
 */
const profile = (repeated: LoadedProject['repeated']): SourceProfile => ({
  parse(raw, source) {
    const { data, error } = SourceSchema.safeParse(readManifest(raw, source))
    if (!data) throw new Error(`${source.manifestPath} is not valid.\n${z.prettifyError(error)}`)
    const { project, sources, agents } = data
    const own = {
      tasks: deepMerge(library.tasks, data.tasks) as typeof data.tasks,
      flows: { ...library.flows, ...standardFlows().flows, ...data.flows }, agents,
    }
    for (const kind of ['tasks', 'flows'] as const) {
      for (const name of Object.keys(own[kind])) if (!Object.hasOwn(data[kind], name)) repeated[kind].add(`${source.name}:${name}`)
    }
    return { config: { ...withOwnProject(own, { name: source.name, project: deepMerge(standardProject, project) as typeof project, branch: branchOf(source) }), sources } }
  },
  // `project` is used above. The orgs of a source and what else CumulusCI keeps in the file do nothing for the project that uses it.
  sections: Object.fromEntries(['project', 'orgs', 'services', 'plans', 'minimum_cumulusci_version'].map(name => [name, () => ({ entries: {} })])),
})

/** A repository has a branch only if its source names one, as in CumulusCI. A folder has the one that is checked out where the run starts. */
function branchOf({ origin }: LoadedSource): string | null | undefined {
  if (origin.kind !== 'git') return undefined
  return /^branch (.+)$/.exec(origin.pin ?? '')?.[1] ?? null
}

/** flowkit looks for each class of a source in the source's own files. Nimba's classes are not there. */
function withBuiltInClasses(tasks: ProjectConfig['tasks']): ProjectConfig['tasks'] {
  return Object.fromEntries(Object.entries(tasks).map(([name, task]) => {
    const own = task.class_path?.slice(task.class_path.lastIndexOf(':') + 1)
    return [name, own && Object.hasOwn(builtInTasks, own) ? { ...task, class_path: own } : task]
  }))
}

/**
 * flowkit reads the checks of a nested flow when it reaches that flow. One that always stops, such as an incomplete flow
 * from another repository, would leave the steps before it done. So the outer flow gets the check too, and stops first.
 */
function withEarlyStops(flows: ProjectConfig['flows']): ProjectConfig['flows'] {
  type Checks = NonNullable<ProjectConfig['flows'][string]['checks']>
  const stops = (name: string, outer: readonly string[] = []): Checks => {
    const { checks = [], steps } = flows[name] ?? { steps: {} }
    const own = checks.filter(({ when, action }) => when === true && action === 'error')
    if (own.length || outer.includes(name)) return own
    return Object.values(steps).flatMap(({ flow, when, ignore_failure }) => flow === undefined || when !== undefined || ignore_failure ? [] : stops(flow, [...outer, name]))
  }
  return Object.fromEntries(Object.entries(flows).map(([name, flow]) => {
    const inherited = stops(name).filter(check => !flow.checks?.includes(check))
    return [name, inherited.length ? { ...flow, checks: [...inherited, ...flow.checks ?? []] } : flow]
  }))
}

/** Fetch the repositories a project uses, with the user's GitHub token. */
export async function fetchSources(lock: 'frozen' | 'refresh', folder = process.cwd()): Promise<LoadedSource[]> {
  const { sources } = await withGitHubToken(() => loadProject(folder, lock))
  return Object.values(sources.sources)
}
