import type { FlowRunner, FlowStepResult, PlanStep } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Project } from '../project.js'
import { PackageDataFromCommitStatus } from '../tasks/package-data.js'
import { CreatePackageVersion, PromotePackageVersion } from '../tasks/package-version.js'

// The project can replace any task and declare its own outputs. Only trust the built-in classes and their schemas.
const approved = new Map<string, object>([
  ['nimba.CreatePackageVersion', CreatePackageVersion.outputs],
  ['nimba.PromotePackageVersion', PromotePackageVersion.outputs],
  ['nimba.PackageDataFromCommitStatus', PackageDataFromCommitStatus.outputs],
])
const versionId = z.string().regex(/^04t[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/)
const fields = z.object({
  subscriber_package_version_id: versionId,
  version_id: versionId,
  package_id: z.string().regex(/^0Ho[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/),
  version_number: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/),
  dependencies: z.array(z.object({ version_id: versionId })),
})
export type FlowOutputs = Record<string, z.infer<typeof fields>[keyof z.infer<typeof fields>]>
export type SelectOutputs = (steps: FlowStepResult[]) => FlowOutputs

function plannedSteps(runner: FlowRunner, flow: string, path: string) {
  const route: PlanStep[] = []
  for (const part of path.split('/')) {
    const parent = route.at(-1)
    const step = parent && parent.type !== 'flow' ? undefined
      : runner.describeFlow(parent?.name ?? flow).steps.find(item => String(item.stepNumber) === part)
    if (!step || step.skipped || step.when === false) {
      throw new NimbaError('INVALID_FLOW_OUTPUT', `Flow ${flow} has no enabled step at ${path}.`)
    }
    route.push(step)
  }
  return route
}

function returned(steps: FlowStepResult[], route: PlanStep[]) {
  for (const expected of route) {
    const step = steps.find(item => item.stepNumber === expected.stepNumber)
    if (!step || step.name !== expected.name || step.type !== expected.type || step.skipped || step.ignoredFailure || !step.result?.success) return
    if (step.type === 'task') return step.result.data
    steps = step.nestedSteps ?? []
  }
}

/** Reject bad selectors before connecting to an org or building a package. */
export async function prepareFlowOutputs(project: Project, flow: string, selectors: string[]): Promise<SelectOutputs> {
  const runner = await project.runner()
  const aliases = new Set<string>()
  const requests = selectors.map(selector => {
    const match = /^([a-zA-Z][a-zA-Z0-9_-]*)=(\d+(?:\/\d+)*)\.([a-z_]+)$/.exec(selector)
    if (!match) throw new NimbaError('INVALID_FLOW_OUTPUT', 'Use --output alias=step.field, for example --output version-id=1.subscriber_package_version_id.')
    const [, alias, path, key] = match
    if (aliases.has(alias!.toLowerCase()) || alias! in Object.prototype) {
      throw new NimbaError('INVALID_FLOW_OUTPUT', `Choose a different output name for ${alias}.`)
    }
    aliases.add(alias!.toLowerCase())
    const route = plannedSteps(runner, flow, path!)
    const task = route.at(-1)!
    const outputs = task.type === 'task' && approved.get(project.config.tasks[task.name]?.class_path ?? '')
    const field = fields.keyof().safeParse(key)
    if (!outputs || !field.success || !Object.hasOwn(outputs, field.data)) {
      throw new NimbaError('INVALID_FLOW_OUTPUT', `Step ${path} cannot export ${key}. Select a supported package output.`)
    }
    return { alias: alias!, path, route, field: field.data }
  })
  return steps => Object.fromEntries(requests.map(({ alias, path, route, field }) => {
    const value = fields.shape[field].safeParse(returned(steps, route)?.[field])
    if (!value.success) throw new NimbaError('FLOW_OUTPUT_UNAVAILABLE', `Step ${path} did not return a valid ${field} for ${alias}.`)
    return [alias, value.data]
  }))
}
