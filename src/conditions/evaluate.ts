import type { ConditionEvaluator, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { currentBranch } from '../github/checkout.js'
import { installedPackages } from '../packages/versions.js'
import type { Org } from '../salesforce/org.js'
import { parseCondition, type Call, type Packages } from './condition.js'

type Values = Record<string, unknown>
export const branchField = 'project_config.repo_branch'

/** Runs a task that a condition calls, and gives its answer. `key` names the call in its condition. */
export type Ask = (call: Call, key: string) => Promise<unknown>

/** Decides each `when` in nimba.yml from the project's settings, its branch and the org. */
export const conditionEvaluator = (project: Values, { org, projectDir }: { org?: Org; projectDir: string }, ask: Ask): ConditionEvaluator => async text =>
  decider(await projectFields(text, project, projectDir), org, ask)(text)

/** What a condition reads from the project, by field. A release keeps these, because an install has no project. */
export async function projectFields(text: string, project: Values, projectDir: string): Promise<Values> {
  const fields = [...parseCondition(text).fields].filter(field => field.startsWith('project_config.'))
  return Object.fromEntries(await Promise.all(fields.map(async field =>
    [field, field === branchField ? await currentBranch(projectDir) ?? null : lookup(project, field.split('__').slice(1))] as const)))
}

/** Decides conditions from one look at the org: a value it has read once, it does not read again. */
export function decider(fromProject: Values, org: Org | undefined, ask: Ask): (text: string) => Promise<boolean> {
  const values = new Map(Object.entries(fromProject))
  return async text => {
    const condition = parseCondition(text)
    for (const field of condition.fields) if (!values.has(field)) values.set(field, await readOrg(field, org))
    for (const [key, call] of condition.calls) if (!values.has(key)) values.set(key, await ask(call, key))
    return condition.test(field => values.get(field))
  }
}

/** The answer in a task's result, which the task returns as `result`. */
export function answerOf({ success, data, error }: TaskResult, task: string): unknown {
  if (!success) throw error ?? new NimbaError('CONDITION_FAILED', `${task} failed.`)
  if (!data || !('result' in data)) throw new NimbaError('CONDITION_FAILED', `A condition cannot use ${task}, because the task returns no result.`)
  return data.result
}

async function readOrg(field: string, org: Org | undefined): Promise<unknown> {
  if (!org) throw new NimbaError('ORG_REQUIRED', `A condition reads ${field}. Name an org with --org.`)
  switch (field) {
    case 'org_config.scratch': return org.identity.kind === 'scratch'
    case 'org_config.username': return org.identity.username
    case 'org_config.org_id': return org.identity.orgId
    case 'org_config.instance_url': return org.connection.instanceUrl
    case 'org_config.namespace': return org.namespace
    case 'org_config.installed_packages': return packagesByName(org)
    default: throw new NimbaError('CONDITION_UNSUPPORTED', `Nimba cannot read ${field}.`)
  }
}

/** A project setting, or null where there is none, as in CumulusCI. */
export function lookup(project: Values, path: string[]): unknown {
  let value: unknown = project
  for (const key of path) value = isMapping(value) && Object.hasOwn(value, key) ? value[key] : null
  return value ?? null
}

const isMapping = (value: unknown): value is Values => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Installed versions by package ID, by namespace, and by `namespace@version`. */
async function packagesByName(org: Org): Promise<Packages> {
  const packages: Packages = {}
  for (const found of await installedPackages(org)) {
    const { packageId, namespace, major, minor, patch, build, beta } = found
    const version = `${major}.${minor}${patch ? `.${patch}` : ''}${beta ? `b${build}` : ''}`
    for (const key of [packageId, ...namespace ? [namespace, `${namespace}@${version}`] : []]) (packages[key] ??= []).push(found)
  }
  return packages
}
