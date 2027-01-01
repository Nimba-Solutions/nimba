import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { connect } from '../src/daemon/client.js'
import { Project } from '../src/daemon/sdk.js'
import { jobKinds } from '../src/salesforce/jobs-status.js'
import { metadataOrg } from './metadata.js'
import { records, type Received } from './server.js'

const username = 'proof@example.invalid'
const orgId = '00D000000000001'

async function authorize(home: string, instanceUrl: string) {
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home)
  vi.stubEnv('SF_USE_GENERIC_UNIX_KEYCHAIN', 'true')
  expect(homedir()).toBe(home)
  const { StateAggregator } = await import('@salesforce/core')
  const state = await StateAggregator.create()
  expect(state.orgs.getPath(username).startsWith(home + sep)).toBe(true)
  await state.orgs.read(username, false, false)
  state.orgs.set(username, { username, accessToken: 'test-access', instanceUrl, orgId })
  await state.orgs.write(username)
}

async function crash(reply: (request: Received) => unknown, task: string, options: Record<string, unknown>,
  reached: () => boolean, verify: (project: Project, id: string, requests: Received[]) => Promise<void>, onCrash?: () => void) {
  const home = await mkdtemp(join(tmpdir(), 'nimba-crash-'))
  const server = await metadataOrg({ reply: request => {
    if (request.path === '/services/data') return [{ version: '64.0' }]
    if (request.soql?.includes('FROM Organization')) return records({
      Id: orgId, IsSandbox: true, TrialExpirationDate: '2030-01-01', NamespacePrefix: null,
    })
    return reply(request)
  } })
  let child: ChildProcess | undefined
  async function boot() {
    child = spawn(process.execPath, [resolve('dist/cli/index.js'), 'daemon', 'serve'],
      { cwd: home, windowsHide: true, stdio: 'ignore' })
    return vi.waitFor(() => connect(false, home), { timeout: 30000, interval: 150 })
  }
  async function terminate() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  try {
    await authorize(home, server.org.connection.instanceUrl)
    await writeFile(join(home, 'nimba.yml'), JSON.stringify({
      tasks: { marker: { class_path: 'nimba.LogLine', options: { line: 'private-marker' } }, proof: { class_path: task } },
      flows: { demo: { steps: { 1: { task: 'marker' }, 2: { task: 'proof' }, 3: { task: 'marker' } } } },
    }))
    await writeFile(join(home, 'package.json'), '{"type":"module"}')
    await copyFile('tests/fixtures/crash-jobs.mjs', join(home, 'proof.js'))
    const project = await Project.load(home)
    await boot()
    let id = ''
    const result = project.runFlow('demo', { proof: options }, { org: username, onStart: value => { id = value } }).catch(error => error)
    await Promise.race([
      vi.waitFor(() => expect(reached()).toBe(true), { timeout: 30000 }),
      result.then(value => { throw value.error ?? value }),
    ])
    await terminate()
    await result
    onCrash?.()
    const restarted = await boot()
    expect((await restarted.get(id)).state).toBe('interrupted')
    await verify(project, id, server.received)
    const review = await project.reviewRun(id)
    expect(review).toMatchObject({
      state: 'interrupted', incomplete: false, jobs: await project.jobs(id),
      steps: [{ step: 1, state: 'started' }, { step: 1, state: 'done' }, { step: 2, state: 'started' }],
    })
    expect(review.actions.length).toBeGreaterThan(0)
    expect(JSON.stringify(review)).not.toMatch(/private-marker|test-access|proof@example/)
    await restarted.shutdown()
  } finally {
    await terminate()
    await server.close()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

it('records an unanswered install and attaches its verified request ID without resubmission', async () => {
  let submitted = false, writes = 0, reply!: () => void
  const remoteId = '0Hf000000000001'
  await crash(({ path, method, soql }) => {
    if (method === 'POST' && path.includes('PackageInstallRequest')) {
      writes++
      // The org has assigned an ID but the daemon dies before the response arrives.
      return new Response(new ReadableStream({
        start(controller) {
          reply = () => controller.close()
          submitted = true
        },
      }))
    }
    if (soql?.includes('FROM PackageInstallRequest WHERE Id')) return records({ Id: remoteId, Status: 'SUCCESS' })
    return records()
  }, 'nimba.InstallPackage', { version: '04t000000000001' }, () => submitted, async (project, id) => {
    const review = await project.reviewRun(id)
    expect(review.jobs).toMatchObject([{ kind: 'install', state: 'intent' }])
    expect(review.writes.unanswered).toHaveLength(1)
    const jobId = review.jobs[0]!.id
    expect(review.actions.join(' ')).toContain(jobId)
    await expect(project.reconcileJob(jobId, remoteId)).resolves.toMatchObject({ state: 'succeeded', salesforceId: remoteId })
    expect(writes).toBe(1)
  }, () => reply())
}, 120000)

it('resumes an accepted install after process death without submitting twice or passing the parent run', async () => {
  let writes = 0, polls = 0, ready = false
  await crash(({ path, method, soql }) => {
    if (method === 'POST' && path.includes('PackageInstallRequest')) {
      writes++
      return { id: '0Hf000000000001', success: true, errors: [] }
    }
    if (soql?.includes('FROM PackageInstallRequest WHERE Id')) {
      polls++
      return records({ Id: '0Hf000000000001', Status: ready ? 'SUCCESS' : 'IN_PROGRESS' })
    }
    return records()
  }, 'nimba.InstallPackage', { version: '04t000000000001' }, () => polls > 0, async (project, id) => {
    expect(await project.writes(id)).toMatchObject([{ status: 200 }])
    await vi.waitFor(async () => expect(await project.jobs(id)).toMatchObject([{ state: 'succeeded' }]), { timeout: 30000 })
    expect(writes).toBe(1)
    expect(polls).toBeGreaterThan(1)
  }, () => { ready = true })
}, 120000)

const ids = {
  deploy: '0Af000000000001', retrieve: '09S', package: '08c', upload: '0HD', apex: '707', install: '0Hf', bulk: '750',
} satisfies Record<typeof jobKinds[number], string>

function status({ soql, path }: Received) {
  if (soql?.includes('FROM PackageInstallRequest')) return records({ Status: 'SUCCESS' })
  if (soql?.includes('FROM Package2VersionCreateRequest')) return records({ Status: 'Success', Package2VersionId: '05i' })
  if (soql?.includes('FROM PackageUploadRequest')) return records({ Status: 'SUCCESS', MetadataPackageVersionId: '04t' })
  if (soql?.includes('FROM ApexTestQueueItem')) return records({ Status: 'Completed' })
  if (soql?.includes('FROM ApexTestResult')) return records({ Outcome: 'Fail' })
  if (path.endsWith('/job/750')) return {
    state: 'Closed', numberBatchesQueued: 0, numberBatchesInProgress: 0,
    numberBatchesFailed: 0, numberRecordsFailed: 0, numberRecordsProcessed: 1,
  }
  return records()
}

it.each(['intent', 'submitted', 'accepted', 'completed'])('restarts after %s without replaying any submission', async phase => {
  const moduleUrl = pathToFileURL(resolve('dist/salesforce/jobs.js')).href
  let ready = false
  await crash(request => {
    if (request.path === '/fixture/ready') ready = true
    const kind = jobKinds.find(key => request.path === '/fixture/' + key)
    if (kind) return { id: ids[kind] }
    return status(request)
  }, 'proof', { phase, kinds: jobKinds, moduleUrl }, () => ready, async (project, id, requests) => {
    const ambiguous = phase === 'intent' || phase === 'submitted'
    await vi.waitFor(async () => {
      const jobs = await project.jobs(id)
      expect(jobs).toMatchObject(jobKinds.map(kind => ({
        kind, state: ambiguous ? 'intent' : phase === 'accepted' && kind === 'apex' ? 'failed' : 'succeeded',
        ...!ambiguous && { salesforceId: ids[kind] },
      })))
    }, { timeout: 30000 })
    if (ambiguous) {
      for (const job of await project.jobs(id)) await expect(project.resumeJob(job.id)).rejects.toMatchObject({ code: 'JOB_UNCONFIRMED' })
      if (phase === 'intent') {
        const [first] = await project.jobs(id)
        await expect(project.reconcileJob(first!.id, 'verified-closed')).resolves.toMatchObject({ state: 'reviewed' })
      }
    }
    const writes = requests.filter(request => request.method === 'POST' && !request.path.includes('/Soap/'))
    expect(writes.map(request => request.path)).toEqual(phase === 'intent' ? [] : jobKinds.map(kind => '/fixture/' + kind))
    const checks = requests.filter(request => request.path.includes('/Soap/') || request.soql && !request.soql.includes('FROM Organization')
      || request.path.endsWith('/job/750'))
    expect(checks).toHaveLength(phase === 'accepted' ? jobKinds.length + 1 : 0)
  })
}, 120000)
