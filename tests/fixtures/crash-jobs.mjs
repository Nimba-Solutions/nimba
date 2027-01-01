import { OrgTask } from 'nimba'

// Hold a foreground run open after the same journal transition for every job kind.
// The fixture simulates submissions. Recovery uses the real Salesforce status APIs.
export default class CrashJobs extends OrgTask {
  async execute() {
    const { moduleUrl, phase, kinds } = this.options
    const { beginJob } = await import(moduleUrl)
    const { connection } = this.org
    const url = connection.instanceUrl + '/fixture/'
    for (const kind of kinds) {
      const job = await beginJob(this.org, kind, kind === 'bulk' ? 1 : undefined)
      if (!job) throw new Error('The job tracker is missing.')
      if (phase === 'intent') continue
      const { id } = await connection.request({ method: 'POST', url: url + kind, body: '{}' })
      if (phase === 'submitted') continue
      await job.accepted(id)
      if (phase === 'completed') await job.finish(true)
    }
    await connection.request({ method: 'GET', url: url + 'ready' })
    await new Promise(() => {})
  }
}
