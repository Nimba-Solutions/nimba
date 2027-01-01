import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { TaskFailure } from '@db-lyon/flowkit'
import type { RunContext } from '@db-lyon/flowkit/daemon'
import type { Project } from '../project.js'
import { failureFacts, isApexDeploy } from '../recovery/task.js'

/** Keep the initial dirty checkout. A retry may change existing Apex classes only. */
async function sourceTree(root: string) {
  const classes = new Map<string, string>()
  const other = new Map<string, string>()
  async function visit(path: string) {
    const file = join(root, path)
    const info = await lstat(file)
    if (info.isDirectory()) {
      for (const child of await readdir(file)) await visit(path + '/' + child)
      return
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error()
    const files = /^force-app\/main\/default\/classes\/[A-Za-z]\w{0,79}\.cls$/.test(path) ? classes : other
    files.set(path, createHash('sha256').update(await readFile(file)).digest('hex'))
  }
  await visit('force-app')
  return { classes, other }
}

export async function configuration(root: string) {
  const names = ['nimba.yml', 'nimba.local.yml', 'sfdx-project.json', 'flowkit-sources.lock', 'nimba-plugins.lock', '.forceignore']
  if (process.env.NIMBA_ENV) names.push('nimba.' + process.env.NIMBA_ENV + '.yml')
  const hash = createHash('sha256')
  for (const name of names) {
    const file = join(root, name)
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) continue
    if (!info.isFile()) throw new Error()
    hash.update(name).update(createHash('sha256').update(await readFile(file)).digest())
  }
  return hash.digest('hex')
}

export function deploymentReview(ctx: RunContext, project: Project, config: string) {
  let before: Awaited<ReturnType<typeof sourceTree>> | undefined
  return {
    async capture(task: string) {
      // Missing or linked metadata disables replay without blocking the initial task.
      if (project.config.tasks[task]?.class_path === 'nimba.Deploy') {
        before = await sourceTree(project.directory).catch(() => undefined)
      }
    },
    onFailure,
  }

  async function onFailure(scratch: boolean, failure: TaskFailure): Promise<'retry' | 'stop'> {
    const evidence = failureFacts(failure)
    const detail = { evidence: evidence.slice(0, 8), total: evidence.length }
    ctx.emit('diagnostic', detail)
    const stop = 'stop'
    if (!scratch || !before || failure.settings.mode !== 'repair' || failure.signal?.aborted
      || !await isApexDeploy(project, failure, { local: true, evidence })) return stop
    const paths = detail.evidence.map(fact => fact.code === 'DEPLOY_FAILED' && fact.location?.path)
    const root = project.directory
    if (evidence.length !== paths.length || !paths.every(path => path && before?.classes.has(path))
      || !isDeepStrictEqual(before, await sourceTree(root)) || await configuration(root) !== config) return stop
    if (await ctx.ask({ attempt: failure.attempt, ...detail }) !== 'retry') return stop
    ctx.signal.throwIfAborted()
    const after = await sourceTree(root)
    const edits = [...before.classes].filter(([file, hash]) => after.classes.get(file) !== hash)
    const safe = isDeepStrictEqual(before.other, after.other) && before.classes.size === after.classes.size
      && edits.length > 0 && edits.every(([file]) => paths.includes(file) && after.classes.has(file))
      && await configuration(root) === config
    if (!safe) ctx.emit('retry_refused', { code: 'EXPECTED_APEX_EDIT' })
    before = after
    return safe ? 'retry' : stop
  }
}
