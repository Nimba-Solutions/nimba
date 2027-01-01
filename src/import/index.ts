import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { loadRawYaml, type FlowDefinition } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { standardResolutions } from '../github/resolution.js'
import { importYaml } from './comments.js'
import { Converter, type Library, type Omission, type Task } from './convert.js'
import { isValues, overStandard, readCumulusCI, standard, type CciConfig, type Values } from './cumulusci.js'
import { releaseNotes } from './release-notes.js'
import { dependencyResolutions } from './resolutions.js'
import { convertServices } from './services.js'
import { convertSources, isOrigin, usedSources, type Origin } from './sources.js'

/** Only complete flows appear in `flows`. */
export type ImportResult = { file: string; tasks: string[]; flows: string[]; incomplete: string[]; omissions: Omission[] }

const library = loadRawYaml(join(import.meta.dirname, '..', 'library.yml')) as Library
/** Takes the place of a built-in task that the project changed in a way Nimba cannot follow. */
const notImported = 'nimba.NotImported'
const { git } = standard.project as { git: Values & { release_notes: Values } }
/** The default branch is null, because each repository on GitHub says which one it has. */
export const standardProject: Values = { ...standard.project, git: { ...git, default_branch: null, release_notes: releaseNotes(git.release_notes) }, dependencies: [], dependency_resolutions: standardResolutions, unpackaged_directory: 'unpackaged' }

/** CumulusCI's standard flows: the ones Nimba can run, and what each of the others waits for. */
export function standardFlows(): { flows: Record<string, FlowDefinition>; waiting: Record<string, string[]> } {
  const converter = new Converter(standard, {}, library)
  const [flows, waiting]: [Record<string, FlowDefinition>, Record<string, string[]>] = [{}, {}]
  for (const name of Object.keys(standard.flows ?? {})) {
    const { definition, gaps } = converter.flow(name)
    if (gaps.length) waiting[name] = gaps
    else flows[name] = definition
  }
  return { flows, waiting }
}

/** Write nimba.yml from cumulusci.yml. */
export function importProject(directory: string, { dryRun = false, overwrite = false } = {}): ImportResult {
  const file = join(directory, 'nimba.yml')
  const source = join(directory, 'cumulusci.yml')
  if (!existsSync(source)) throw new NimbaError('CUMULUSCI_NOT_FOUND', `There is no cumulusci.yml in ${directory}.`)
  if (!dryRun && !overwrite && existsSync(file)) throw new NimbaError('NIMBA_EXISTS', `${file} already exists. Use --overwrite to replace it or --dry-run to preview the import.`)
  const { text, report } = planImport(directory)
  if (!dryRun) writeImport(file, text, overwrite)
  return report
}

export function planImport(directory: string) {
  const source = join(directory, 'cumulusci.yml')
  const file = join(directory, 'nimba.yml')
  const own = readCumulusCI(source)
  const omissions: Omission[] = []
  const comments = new Map<string, Values>()
  const { incomplete, sources, ...converted } = work(own, directory, omissions, { comments })
  const services = convertServices(own, omissions)
  const output = {
    project: projectSettings(own.project ?? {}, omissions),
    orgs: orgs(own, omissions),
    ...Object.keys(services).length && { services },
    ...Object.keys(sources).length && { sources },
    ...converted,
  }
  leftOver(own, omissions)
  const text = '# Imported from cumulusci.yml.\n' + importYaml(own, output, omissions, comments)
  return { text, report: {
    file, omissions,
    tasks: Object.keys(output.tasks),
    flows: Object.keys(output.flows).filter(name => !incomplete.includes(name)), incomplete,
  } }
}

/** Finish writing the replacement before touching a file the user may have edited. */
function writeImport(file: string, text: string, overwrite: boolean) {
  if (!overwrite) return writeFileSync(file, text, { flag: 'wx' })
  const draft = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(draft, text, { flag: 'wx', mode: 0o600 })
    renameSync(draft, file)
  } finally {
    rmSync(draft, { force: true })
  }
}

/**
 * What the manifest of a source says, as nimba.yml would. A repository that has only a cumulusci.yml is converted
 * each time. A task that cannot convert fails when a step reaches it, because nobody edits this result.
 *
 * A project can use its own latest release as a source, and that release then names itself. Loading it again would never
 * end, so the flows of that release that use it are incomplete.
 */
export function readManifest(raw: unknown, { manifestPath, root, origin }: { manifestPath: string; root: string; origin: Origin }): unknown {
  if (basename(manifestPath) !== 'cumulusci.yml') return raw
  const converted = join(root, 'nimba.yml')
  if (existsSync(converted)) return loadRawYaml(converted) ?? {}
  const own = readCumulusCI(manifestPath)
  const omissions: Omission[] = []
  const { tasks, flows, sources } = work(own, root, omissions, { origin })
  for (const { kind, name, reason } of omissions) if (kind === 'task') tasks[name] ??= { class_path: notImported, options: { reason } }
  const used = usedSources(own)
  return { project: projectSettings(own.project ?? {}, omissions), tasks, flows, sources: Object.fromEntries(Object.entries(sources).filter(([name]) => used.has(name))) }
}

function work(own: CciConfig, directory: string, omissions: Omission[], { origin, comments }: { origin?: Origin; comments?: Map<string, Values> }) {
  const sources = Object.fromEntries(Object.entries(convertSources(own, directory, omissions)).filter(([, source]) => !origin || !isOrigin(source, origin)))
  const converter = new Converter(overStandard(own), own, library, new Set(Object.keys(sources)), comments)
  const tasks: Record<string, Task> = {}
  const flows: Record<string, FlowDefinition> = {}
  const incomplete: string[] = []
  for (const name of new Set([...Object.keys(own.tasks ?? {}), ...converter.movedTasks()])) {
    const task = converter.task(name)
    if (typeof task !== 'string') {
      tasks[name] = task.definition
      for (const note of task.notes) omissions.push({ kind: 'task', name, reason: `it ${note}`, fix: 'Nothing, unless you relied on it.' })
    } else {
      omissions.push({ kind: 'task', name, reason: task, fix: 'Define it in nimba.yml another way, or write it as a TypeScript task of this project.' })
    }
  }
  const ready = standardFlows().flows
  for (const name of new Set([...Object.keys(own.flows ?? {}), ...Object.keys(ready)])) {
    const { definition, gaps, notes } = converter.flow(name)
    const mine = Object.hasOwn(own.flows ?? {}, name)
    if (!mine && !gaps.length) continue
    if (origin || (mine ? Object.keys(definition.steps).length : comments?.has(name))) flows[name] = definition
    if (gaps.length) incomplete.push(name)
    if (gaps.length) omissions.push({ kind: 'flow', name, reason: `incomplete: ${gaps.join('; ')}`,
      fix: 'Review the flow and restore the missing steps before running it.' })
    if (mine) for (const note of notes) omissions.push({ kind: 'flow', name, reason: note, fix: 'Nothing, unless you relied on it.' })
  }
  for (const [name, plan] of Object.entries(own.plans ?? {})) {
    // A plan can have the name of a flow, and a step can run that flow.
    const flow = Object.hasOwn(flows, name) || Object.hasOwn(ready, name) || Object.hasOwn(own.flows ?? {}, name) ? `${name}_plan` : name
    const { definition, gaps, notes } = converter.plan(flow, plan)
    flows[flow] = definition
    if (gaps.length) incomplete.push(flow)
    if (gaps.length) omissions.push({ kind: 'plan', name, reason: `incomplete: ${gaps.join('; ')}`, fix: `Review the steps and checks in ${flow} before publishing it.` })
    for (const note of notes) omissions.push({ kind: 'plan', name, reason: note, fix: 'Nothing, unless you relied on it.' })
  }
  return { tasks, flows, sources, incomplete }
}

function projectSettings(own: Values, omissions: Omission[]): Values {
  const { dependency_resolutions: _, ...settings } = own
  try {
    const resolutions = dependencyResolutions(own)
    if (resolutions) settings.dependency_resolutions = resolutions
  } catch (error) {
    omissions.push({ kind: 'project', name: 'dependency_resolutions', reason: (error as Error).message, fix: 'Dependencies use the standard strategies until you add yours.' })
  }
  const { directory, ...ownPackage } = isValues(settings.package) ? settings.package : {}
  if (settings.source_format !== 'sfdx') settings.package = { ...ownPackage, directory: directory ?? 'src' }
  else if (directory) {
    settings.package = ownPackage
    omissions.push({ kind: 'project', name: 'package.directory', reason: 'Nimba deploys source format as it is, and needs no folder to convert it into', fix: 'Nothing, unless you relied on it.' })
  }
  if (isValues(settings.git) && 'release_notes' in settings.git) {
    const { release_notes, ...git } = settings.git
    try {
      settings.git = { ...git, release_notes: releaseNotes(isValues(release_notes) ? release_notes : {}) }
    } catch (error) {
      settings.git = git
      omissions.push({ kind: 'project', name: 'git.release_notes', reason: (error as Error).message, fix: 'The notes get the standard sections.' })
    }
  }
  // YAML reads 53.0 as the number 53, and Salesforce needs the text 53.0.
  if (isValues(settings.package) && typeof settings.package.api_version === 'number') {
    settings.package = { ...settings.package, api_version: settings.package.api_version.toFixed(1) }
  }
  return settings
}

const orgSettings = ['config_file', 'days', 'namespaced', 'setup_flow', 'noancestors', 'release']

function orgs(own: CciConfig, omissions: Omission[]): { scratch: Values } {
  const scratch = isValues(own.orgs) && isValues(own.orgs.scratch) ? own.orgs.scratch : {}
  return { scratch: Object.fromEntries(Object.entries(scratch).map(([name, org]) => {
    const settings = Object.entries(isValues(org) ? org : {})
    const unknown = settings.filter(([key]) => !orgSettings.includes(key)).map(([key]) => key)
    if (unknown.length) omissions.push({ kind: 'org', name, reason: `Nimba orgs have no ${unknown.join(', ')}`, fix: 'Do this yourself after you create the org.' })
    return [name, Object.fromEntries(settings.filter(([key]) => orgSettings.includes(key)))]
  })) }
}

function leftOver(own: CciConfig, omissions: Omission[]) {
  const known = ['project', 'tasks', 'flows', 'orgs', 'plans', 'services', 'sources', 'minimum_cumulusci_version']
  for (const name of Object.keys(own).filter(key => !known.includes(key))) {
    omissions.push({ kind: 'section', name, reason: 'nimba.yml has no such section', fix: 'Nothing, unless you relied on it.' })
  }
}
