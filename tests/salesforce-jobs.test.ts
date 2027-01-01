import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createVersion } from '../src/packages/create.js'
import { beginJob, SalesforceJobs, type SalesforceJob } from '../src/salesforce/jobs.js'
import { Org } from '../src/salesforce/org.js'
import { localOrg, records } from './server.js'
import { metadataOrg } from './metadata.js'

let directory: string
let file: string
let jobs: SalesforceJobs
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-jobs-'))
  file = join(directory, 'state', 'jobs.json')
  jobs = new SalesforceJobs(file)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

async function interrupted(org: Org, kind: SalesforceJob['kind'], id?: string) {
  await jobs.track(kind, async () => {
    const job = await beginJob(org, kind)
    if (id) await job?.accepted(id)
  })
  return jobs.list(kind)[0]!.id
}

it('never persists or reuses a temporary login as a username', async () => {
  const username = '00D000000000001!temporary-login'
  const id = await interrupted({ identity: { orgId: '00D', username, kind: 'scratch' } } as Org, 'deploy', '0Af')
  expect(await readFile(file, 'utf8')).not.toContain(username)
  await expect(jobs.resume(id)).rejects.toMatchObject({ code: 'JOB_ORG_UNAVAILABLE' })
})

it('records package intent before sending and the accepted ID before polling, without storing the install key', async () => {
  const states: SalesforceJob[] = []
  const server = await localOrg(({ method, soql }) => {
    if (method === 'POST') {
      states.push(...jobs.list())
      return { id: '08c', success: true, errors: [] }
    }
    if (soql?.includes('FROM Package2 ')) return records({ Id: '0Ho' })
    if (soql?.includes('FROM Package2VersionCreateRequest')) {
      states.push(...jobs.list())
      return records({ Status: 'Success', Package2VersionId: '05i' })
    }
    return records({ SubscriberPackageVersionId: '04t', MajorVersion: 1, MinorVersion: 0, PatchVersion: 0, BuildNumber: 1 })
  })
  try {
    await jobs.track('run', () => createVersion(server.org, new Map(), {
      package_name: 'App', package_type: 'Unlocked', force_upload: true, install_key: 'private key', dependencies: [],
    }, noopLogger))
    expect(states).toMatchObject([{ state: 'intent' }, { state: 'accepted', salesforceId: '08c' }])
    expect(new SalesforceJobs(file).list('run')).toMatchObject([{ state: 'succeeded', resultId: '05i' }])
    expect(JSON.stringify(jobs.list())).not.toContain(server.org.identity.username)
    expect(await readFile(file, 'utf8')).not.toContain('private key')
  } finally { await server.close() }
})

it('reuses a matching package build on a fresh GitHub runner and refuses ambiguous reruns', async () => {
  for (const [key, value] of Object.entries({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY_ID: '7',
    GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '18', GITHUB_RUN_ATTEMPT: '1', NIMBA_PACKAGE_HUB_ID: '00D000000000001' }))
    vi.stubEnv(key, value)
  let tag = '', submissions = 0, matches = 1, exists = true
  const server = await localOrg(({ method, soql, body }) => {
    if (method === 'POST') {
      submissions++
      tag = body.Tag
      return { id: '08c', success: true, errors: [] }
    }
    if (soql?.includes('FROM Package2 ')) return exists ? records({ Id: '0Ho' }) : records()
    if (soql?.includes('AND Tag =')) return tag && soql.includes(tag)
      ? records(...Array.from({ length: matches }, (_, i) => ({ Id: i ? 'other' : '08c' }))) : records()
    if (soql?.includes('FROM Package2VersionCreateRequest')) return records({ Status: 'Success', Package2VersionId: '05i' })
    return records({ SubscriberPackageVersionId: '04t', MajorVersion: 1, MinorVersion: 0, PatchVersion: 0, BuildNumber: 1 })
  })
  const build = (content = 'same') => createVersion(server.org, new Map([['x', Buffer.from(content)]]),
    { package_name: 'App', package_type: 'Unlocked', force_upload: true, dependencies: [] }, noopLogger)
  try {
    const first = await build()
    expect(tag).toMatch(/^run:[a-f0-9]{32}$/)
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2')
    expect(await build()).toEqual(first)
    await expect(build('changed')).rejects.toMatchObject({ code: 'PACKAGE_RUN_UNCONFIRMED' })
    matches = 2
    await expect(build()).rejects.toMatchObject({ code: 'PACKAGE_RUN_UNCONFIRMED' })
    exists = false
    await expect(build()).rejects.toMatchObject({ code: 'PACKAGE_RUN_UNCONFIRMED' })
    expect(submissions).toBe(1)
  } finally { await server.close() }
})

it('checks accepted metadata jobs after restart without deploying again or repeating an uncertain request', async () => {
  const server = await metadataOrg({})
  try {
    const unknown = await interrupted(server.org, 'package')
    const deploy = await interrupted(server.org, 'deploy', '0Af000000000001')
    await interrupted(server.org, 'retrieve', '09S')
    const restarted = new SalesforceJobs(file)
    const repeat = vi.fn(async () => {})
    for (const run of ['package', 'deploy']) {
      await expect(restarted.track(run, repeat)).rejects.toMatchObject({ code: 'JOB_PENDING' })
    }
    expect(repeat).not.toHaveBeenCalled()
    vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
    await restarted.recover()
    expect(restarted.list().map(job => job.state)).toEqual(['intent', 'succeeded', 'succeeded'])
    await expect(restarted.resume(unknown)).rejects.toMatchObject({ code: 'JOB_UNCONFIRMED' })
    expect((await restarted.resume(deploy)).state).toBe('succeeded')
    expect(server.received).toHaveLength(2)
    for (const request of server.received) expect(request.body).toMatch(/check(Deploy|Retrieve)Status/)
  } finally { await server.close() }
})

it('leaves jobs pending on cancellation or unavailable results and checks Apex failures before reporting success', async () => {
  let ready = false
  const server = await localOrg(({ soql }) => {
    if (!ready) return records()
    if (soql?.includes('FROM ApexTestQueueItem')) return records({ Status: 'Completed' })
    if (soql?.includes('FROM ApexTestResult')) return records({ Outcome: 'Fail' })
    return records({ Status: 'SUCCESS', MetadataPackageVersionId: '04t' })
  })
  try {
    await interrupted(server.org, 'apex', '707')
    await interrupted(server.org, 'upload', '033')
    const connect = vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
    await jobs.recover(AbortSignal.abort())
    expect(connect).not.toHaveBeenCalled()
    await jobs.recover()
    expect(jobs.list().every(job => job.state === 'accepted')).toBe(true)
    ready = true
    await jobs.recover()
    expect(jobs.list()).toMatchObject([{ state: 'failed' }, { state: 'succeeded', resultId: '04t' }])
    expect(server.received.every(request => request.method === 'GET')).toBe(true)
  } finally { await server.close() }
})

it('checks installs and bulk writes without resending rows or accepting an incomplete batch', async () => {
  let processed = 1
  const server = await localOrg(({ soql }) => soql ? records({ Status: 'SUCCESS' }) : {
    state: 'Closed', numberBatchesQueued: 0, numberBatchesInProgress: 0,
    numberBatchesFailed: 0, numberRecordsFailed: 0, numberRecordsProcessed: processed,
  })
  try {
    const install = await interrupted(server.org, 'install', '0Hf')
    await jobs.track('rows', async () => {
      for (const id of ['750a', '750b']) await (await beginJob(server.org, 'bulk', 2))!.accepted(id)
    })
    const restarted = new SalesforceJobs(file)
    const [partial, full] = restarted.list('rows')
    expect((await restarted.resume(install, server.org)).state).toBe('succeeded')
    expect((await restarted.resume(partial!.id, server.org)).state).toBe('failed')
    processed = 2
    expect((await restarted.resume(full!.id, server.org)).state).toBe('succeeded')
    expect(server.received.every(request => request.method === 'GET')).toBe(true)
  } finally { await server.close() }
})

it('blocks a new run for the same unresolved operation and only clears the matching job after review', async () => {
  const server = await localOrg(() => records({ Status: 'SUCCESS' }))
  try {
    const id = await interrupted(server.org, 'install')
    const retry = () => jobs.track('retry', () => beginJob(server.org, 'install'))
    await expect(retry()).rejects.toMatchObject({ code: 'JOB_PENDING' })
    await expect(jobs.reconcile(id, 'invalid')).rejects.toMatchObject({ code: 'JOB_ID_INVALID' })
    expect(server.received).toHaveLength(0)
    expect(await jobs.reconcile(id, 'verified-closed')).toMatchObject({ state: 'reviewed', reviewedAt: expect.any(String) })
    await expect(jobs.reconcile(id, 'verified-closed')).rejects.toMatchObject({ code: 'JOB_CHANGED' })
    const retried = await retry()
    await retried!.accepted('0Hf000000000001')
    await expect(jobs.track('another', () => beginJob(server.org, 'install'))).rejects.toMatchObject({ code: 'JOB_PENDING' })
    await expect(jobs.reconcile(jobs.list('retry')[0]!.id, '0Hf000000000002')).rejects.toMatchObject({ code: 'JOB_CHANGED' })
    expect(new SalesforceJobs(file).list().map(item => item.state)).toEqual(['reviewed', 'accepted'])
    expect(await jobs.reconcile(jobs.list('retry')[0]!.id, 'verified-closed')).toMatchObject({
      state: 'reviewed', salesforceId: '0Hf000000000001',
    })
  } finally { await server.close() }
})

it('validates a recovered Salesforce ID against the original login and links it once without another write', async () => {
  let ready = false
  const server = await localOrg(() => ready ? records({ Status: 'IN_PROGRESS' }) : records())
  try {
    const id = await interrupted(server.org, 'install')
    const request = '0Hf000000000001'
    vi.spyOn(Org, 'connect').mockResolvedValue(server.org)
    await expect(jobs.reconcile(id, request)).rejects.toMatchObject({ code: 'JOB_STATUS_MISSING' })
    expect(jobs.list()[0]!.state).toBe('intent')
    ready = true
    const answers = await Promise.allSettled([jobs.reconcile(id, request), jobs.reconcile(id, request)])
    expect(answers.filter(a => a.status === 'fulfilled')).toHaveLength(1)
    expect(jobs.list()).toMatchObject([{ state: 'accepted', salesforceId: request, reviewedAt: expect.any(String) }])
    expect(server.received.every(item => item.method === 'GET')).toBe(true)
  } finally { await server.close() }
})

it('rejects a changed org or user before querying a job', async () => {
  const server = await localOrg(() => records())
  try {
    const id = await interrupted(server.org, 'apex', '707')
    const original = { ...server.org.identity }
    for (const changed of [{ orgId: 'other' }, { username: 'other' }, { kind: 'production' }]) {
      Object.assign(server.org.identity, original, changed)
      await expect(jobs.resume(id, server.org)).rejects.toMatchObject({ code: 'JOB_ORG_MISMATCH' })
    }
    expect(server.received).toHaveLength(0)
  } finally { await server.close() }
})
