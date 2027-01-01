import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { serveWorker } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { withPolicy } from '../policy.js'
import { SalesforceJobs } from '../salesforce/jobs.js'
import { Mutations } from '../salesforce/mutations.js'
import { OrgSessions } from '../salesforce/sessions.js'
import { ProjectPlugins } from './plugins.js'
import { runBackground, startRequest } from './run.js'

const assignment = z.strictObject({ input: startRequest, journal: z.string().refine(isAbsolute) })

serveWorker(async (raw, ctx) => {
  const { input, journal } = assignment.parse(raw)
  if (!ctx.actor || ctx.actor === 'owner' || !ctx.binding || input.sessionId) throw new Error('Invalid assignment.')
  await ctx.checkpoint()
  const root = process.cwd()
  const mutations = new Mutations(join(journal, 'writes'), join(homedir(), '.nimba', 'org-leases'))
  const jobs = new SalesforceJobs(join(journal, 'salesforce.json'))
  const sessions = new OrgSessions()
  const plugins = new ProjectPlugins()
  const work = () => runBackground(input, ctx, root)
  ctx.emit('worker_started')
  try {
    await withPolicy(root, () => sessions.run(() => mutations.run(ctx.id, () =>
      jobs.track(ctx.id, () => plugins.run(root, work, true)))))
  } finally { await plugins.close() }
})
