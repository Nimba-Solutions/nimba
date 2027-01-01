import { noopLogger } from '@db-lyon/flowkit'
import { answerOf, decider } from '../conditions/evaluate.js'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { isOrgCheck } from '../tasks/checks.js'
import { builtInTasks } from '../tasks/index.js'
import type { NimbaContext } from '../tasks/task.js'
import { filesOf, type Release } from './release.js'
import type { Check } from './steps.js'

/** A check whose condition is true in this org. */
export type Finding = Omit<Check, 'when'>

/** Decides the conditions of a release. It runs only the checks that were published with it, with the options they had. */
export function releaseDecider(release: Release, org: Org) {
  const context: NimbaContext = { projectDir: filesOf(release), org, logger: noopLogger }
  return decider(release.project, org, async ({ task }, key) => {
    const { classPath, options = {} } = release.calls[key] ?? {}
    const Check = classPath === undefined ? undefined : builtInTasks[classPath]
    if (!Check || !isOrgCheck(Check)) throw new NimbaError('RELEASE_INVALID', `The release does not hold the check ${task}.`)
    return answerOf(await new Check(context, options).run(), task)
  })
}

/** Run every check of a release, before any step. It only reads the org. */
export async function runChecks(release: Release, org: Org): Promise<Finding[]> {
  const findings: Finding[] = []
  if (release.plan && !release.plan.allowed_org_providers.includes('user') && org.identity.kind !== 'scratch') {
    findings.push({ path: '', action: 'error', message: 'This installs only into a scratch org.' })
  }
  const decide = releaseDecider(release, org)
  for (const { when, ...finding } of release.checks) if (await decide(when)) findings.push(finding)
  return findings
}
