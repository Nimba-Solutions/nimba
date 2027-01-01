import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { TaskRegistry } from '@db-lyon/flowkit'
import { lock } from 'proper-lockfile'
import { NimbaError } from './errors.js'
import { enforce } from './policy.js'
import type { RunOptions } from './project.js'
import { Install, type InstallResult } from './publisher/install.js'
import type { Signals } from './publisher/install-run.js'
import { fileLog } from './publisher/log.js'
import { isLockRequest } from './publisher/org-lock.js'
import { installsDir, openRelease, type Release } from './publisher/release.js'
import { defaultPolicy, journalWrites, stopWhenCancelled, writePolicy, type RequestGuard } from './salesforce/guards.js'
import { Org } from './salesforce/org.js'
import { builtInTasks } from './tasks/index.js'

type Target = { org: string }

/** Install a release into an org, or continue an install that stopped. It needs no project. `leaveOut` names optional steps by path. */
export function installRelease(folder: string, options: RunOptions & Target & Pick<Signals, 'onStep'> & { leaveOut?: string[] }): Promise<InstallResult> {
  const { org: name, confirm = async () => false, guards = [], leaveOut = [], logger } = options
  return withInstall(folder, name, async (install, release, lost) => {
    if (leaveOut.length) await install.leaveOut(leaveOut)
    const signal = AbortSignal.any([lost, ...options.signal ? [options.signal] : []])
    // A cancelled install still has to let go of the org.
    const cancel: RequestGuard = { ...stopWhenCancelled(signal), appliesTo: request => !isLockRequest(request) }
    const org = await Org.connect(name, [cancel, writePolicy(defaultPolicy, confirm), ...guards, journalWrites(install.journal)])
    const { preflight_message, post_install_message, error_message } = release.plan ?? {}
    if (preflight_message) logger?.info(preflight_message)
    logger?.info(`Installing ${release.plan?.title ?? release.name} ${release.version} into ${org.identity.username}.`)
    const result = await install.run(org, { logger, signal, onStep: options.onStep })
    if (result.state === 'done' && post_install_message) logger?.info(post_install_message)
    if (result.state !== 'done' && error_message) logger?.info(error_message)
    return result
  })
}

/** Record what a person found in the org after a step stopped partway. */
export const settleStep = (folder: string, { org, step, ...decision }: Target & { step: string; done: boolean; reason: string }): Promise<void> =>
  withInstall(folder, org, install => install.settle(step, decision))

/**
 * Work on the install of one release in one org, while nobody else does. The log and its lock are
 * named after the org's ID, because two people can sign in to it as different users.
 * `lost` aborts if this process stalls for so long that another one could take the lock.
 */
async function withInstall<T>(folder: string, orgName: string, work: (install: Install, release: Release, lost: AbortSignal) => Promise<T>): Promise<T> {
  const release = await openRelease(folder)
  const { identity } = await Org.connect(orgName)
  const installs = installsDir(release)
  await mkdir(installs, { recursive: true })
  const path = join(installs, `${identity.orgId}.jsonl`)
  const lost = new AbortController()
  const unlock = await lock(path, { realpath: false, stale: 10_000, onCompromised: error => lost.abort(error) }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ELOCKED') throw error
    throw new NimbaError('INSTALL_RUNNING', `Someone else is installing ${release.name} ${release.version} into this org. Try again when they finish.`)
  })
  try {
    const registry = new TaskRegistry({ beforeDynamic: () => enforce('scripts') }).registerClassPaths(builtInTasks)
    return await work(new Install(release, fileLog(path), registry), release, lost.signal)
  } finally {
    // A lock that was lost is not ours to release.
    if (!lost.signal.aborted) await unlock()
  }
}
