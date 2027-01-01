import { isDeepStrictEqual } from 'node:util'
import type { FlowStepResult } from '@db-lyon/flowkit'
import { library } from '../config.js'
import { NimbaError } from '../errors.js'
import type { Project, RunOptions } from '../project.js'
import type { RequestGuard } from '../salesforce/guards.js'
type Typed = Record<string, string>

const idPattern = /^00D[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/
const versionPattern = /^04t[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/

export function checkCiTarget(project: Project, name: string, target: string | undefined, options?: Record<string, Record<string, unknown>>) {
  if (name === 'ci_validate_source' || name === 'ci_test_package') {
    if (!target || !project.orgs.isScratch(target)) {
      throw new NimbaError('INVALID_CI_TARGET', `${name} requires a scratch org defined by the project.`)
    }
    const tasks = name === 'ci_test_package' ? ['install_managed', 'update_dependencies', 'run_tests'] : ['run_tests']
    if (!isDeepStrictEqual(project.config.flows[name], library.flows[name])
      || tasks.some(task => project.config.tasks[task]?.class_path !== library.tasks[task]?.class_path)) {
      throw new NimbaError('INVALID_CI_TARGET', `${name} requires the built-in flow and task classes.`)
    }
  }
  if (name === 'ci_test_package' && (!versionPattern.test(String(options?.install_managed?.version ?? ''))
    || Object.keys(options ?? {}).some(key => !['install_managed', 'update_dependencies'].includes(key)))) {
    throw new NimbaError('INVALID_CI_TARGET', 'Specify the exact package to test with -o install_managed.version=<04t ID>.')
  }
  if (name === 'ci_promote_unlocked' && !versionPattern.test(String(options?.promote_package_version?.version_id ?? ''))) {
    throw new NimbaError('INVALID_CI_TARGET', 'Specify the exact package to promote with -o promote_package_version.version_id=<04t ID>.')
  }
}

/** A skipped installation or empty test run must never count as evidence for promotion. */
export function verifyCiResult(name: string, steps: FlowStepResult[]) {
  if (name !== 'ci_test_package' && name !== 'ci_validate_source') return
  const completed = (task: string) => steps.find(step => step.type === 'task' && step.name === task &&
    !step.skipped && !step.ignoredFailure && step.result?.success)?.result
  const passed = completed('run_tests')?.data?.passed
  if (typeof passed !== 'number' || passed < 1) throw new NimbaError('CI_TESTS_MISSING', 'No Apex tests passed.')
  if (name === 'ci_test_package' && (!completed('update_dependencies') || completed('install_managed')?.data?.installed !== true)) {
    throw new NimbaError('CI_INSTALL_MISSING', 'The scratch org did not complete a fresh package installation.')
  }
}

/** An explicit approval for a single package operation. The project's deny rules still apply. */
export function packageApproval(project: Project, name: string, org: string | undefined, hub: string, options?: Record<string, Typed>) {
  const promote = name === 'ci_promote_unlocked'
  const task = promote ? 'promote_package_version' : 'create_package_version'
  if (!idPattern.test(hub) || !org || project.orgs.isScratch(org)) {
    throw new NimbaError('INVALID_PACKAGE_HUB', 'Specify the Dev Hub with --org and its 00D ID with --package-hub-id.')
  }
  if (!(promote || name === 'ci_build_unlocked' || name === 'ci_build_unlocked_feature')
      || !isDeepStrictEqual(project.config.flows[name], library.flows[name])
      || !isDeepStrictEqual(project.config.tasks[task], library.tasks[task])) {
    throw new NimbaError('INVALID_PACKAGE_HUB', '--package-hub-id requires a built-in unlocked CI build or promotion flow and its original package task.')
  }
  const version = options?.promote_package_version?.version_id
  const expected = options?.promote_package_version?.expected_package_id
  const explicit = version && versionPattern.test(version) && expected && /^0Ho[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(expected)
    && isDeepStrictEqual(options, { promote_package_version: { version_id: version, expected_package_id: expected } })
  if (promote ? !explicit : options !== undefined) {
    throw new NimbaError('INVALID_PACKAGE_HUB', 'A build takes no overrides. Promotion requires the version_id and expected_package_id options of promote_package_version.')
  }
  const guard: RequestGuard = {
    name: 'package-hub', order: 5,
    appliesTo: request => request.writes,
    async before({ org, method, path }) {
      const allowed = promote
        ? method === 'PATCH' && /^\/services\/data\/v\d+\.\d+\/tooling\/sobjects\/Package2Version\/05i[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?\/?$/i.test(path)
        : method === 'POST' && /^\/services\/data\/v\d+\.\d+\/tooling\/sobjects\/Package2(?:VersionCreateRequest)?\/?$/i.test(path)
      if (org.orgId.slice(0, 15) !== hub.slice(0, 15) || org.kind !== 'production' || !allowed) {
        throw new NimbaError('PACKAGE_WRITE_DENIED', 'This write is outside the approved Dev Hub package operation.')
      }
    },
  }
  return (run: RunOptions): RunOptions => ({
    ...run, guards: [...run.guards ?? [], guard],
    confirm: async identity => identity.kind === 'production' && identity.orgId.slice(0, 15) === hub.slice(0, 15),
  })
}
