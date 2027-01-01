import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import { OrgLock } from '../src/publisher/org-lock.js'
import { openRelease } from '../src/publisher/release.js'
import { installRelease, settleStep } from '../src/releases.js'
import type { RequestGuard } from '../src/salesforce/guards.js'
import { Org } from '../src/salesforce/org.js'
import { localOrg, lockAnswers, records } from './server.js'

let directory: string
/** What the org received: the permission sets that steps asked for, and the Apex that they ran. */
let trace: string[]
/** How often the org still refuses each of them. */
let refusals: Record<string, number>
/** The Apex that starts and then throws. */
let thrown: string | undefined
let lock:ReturnType<typeof lockAnswers>
let closing: (() => Promise<unknown>)[]

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  ;[trace, refusals, lock, closing] = [[], {}, lockAnswers(), []]
  const accepts = (name: string) => {
    trace.push(name)
    refusals[name] = (refusals[name] ?? 0) - 1
    return refusals[name]! < 0
  }
  vi.spyOn(Org, 'connect').mockImplementation(async (_name, guards = []) => {
    const { org, close } = await localOrg(({ path, soql, apex, body }) => {
      if (path.endsWith('/executeAnonymous') && apex === thrown) return { compiled: true, success: false, exceptionMessage: 'No sales team' }
      if (path.endsWith('/executeAnonymous')) return accepts(apex!) ? { compiled: true, success: true, line: -1, column: -1 } : { compiled: false, line: 1, compileProblem: apex }
      if (soql?.includes('FROM InstalledSubscriberPackage')) return records()
      if (soql?.includes('FROM User')) return records({ Id: '005A', Username: 'admin@example.com' })
      if (soql?.includes('FROM PermissionSetAssignment')) return records()
      if (!soql) return body.records.map(() => ({ id: '0Pa', success: true, errors: [] }))
      const name = /Name IN \('(\w+)'/.exec(soql)![1]!
      return accepts(name) ? records({ Id: '0PS', Name: name, NamespacePrefix: null }) : records()
    }, { guards: [...guards], lock })
    closing.push(close)
    return org
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(closing.map(close => close()))
  await rm(directory, { recursive: true, force: true })
})

/** A step that is safe to repeat. */
const give = (name: string, more = '') => `{ task: assign_permission_sets, options: { api_names: ${name} }${more} }`
const apex = (code: string, more = '') => `{ task: execute_anon, options: { apex: ${code} }${more} }`
const release = () => join(directory, 'release')
const log = async () => join(release(), 'installs', '00D000000000001.jsonl')

async function publish(flows: string) {
  await rm(release(), { recursive: true, force: true })
  await writeFile(join(directory, 'nimba.yml'), `flows:\n${flows}`)
  return (await Project.load(directory)).publish('setup', '1.0.0', release())
}

/** One run of the install, and what the org received during it. */
async function install(refused: Record<string, number> = {}, guards: RequestGuard[] = []) {
  ;[trace, refusals] = [[], refused]
  const { state } = await installRelease(release(), { org: 'admin@example.com', guards })
  return { state, trace }
}

const hooks = `
  setup:
    on_start: [${give('Start')}]
    on_success: [${apex('Success')}]
    on_failure: [${give('Failure')}, ${give('Failure2')}]
    finally: [${give('Finally')}]
    steps: { 1: ${give('One')}, 2: { flow: inner }, 3: ${give('Three')} }
  inner:
    on_start: [${give('InnerStart')}]
    finally: [${give('InnerFinally')}]
    steps: { 1: ${give('A')}, 2: ${give('B')} }`

it.each([
  ['runs hooks around the steps', hooks, {}],
  ['fails in a nested flow', hooks, { B: 1 }],
  ['fails in on_start', hooks, { Start: 1 }],
  ['fails in the hooks that cannot fail a flow', hooks, { Success: 1, InnerFinally: 1, Finally: 1 }],
  ['goes on after an ignored step, and stops at the next', `
  setup: { steps: { 1: ${give('One', ', ignore_failure: true')}, 2: ${give('Two')}, 3: ${give('Three')} } }`, { One: 1, Two: 1 }],
  ['leaves the rest of an ignored flow', `
  setup: { steps: { 1: { flow: inner, ignore_failure: true }, 2: ${give('Two')} } }
  inner: { steps: { 1: ${give('A')}, 2: ${give('B')} }, on_failure: [${give('Failure')}] }`, { A: 1 }],
  ['repeats a step', `
  setup: { steps: { 1: ${give('One', ', retries: 2')}, 2: ${give('Two', ', retries: 1, retryOn: nothing like this')} } }`, { One: 2, Two: 1 }],
  ['repeats a whole flow, hooks included', `
  setup: { steps: { 1: { flow: inner, retries: 2 }, 2: ${give('Two')} } }
  inner: { steps: { 1: ${give('A')}, 2: ${give('B')} }, on_start: [${give('InnerStart')}], on_failure: [${give('Failure')}] }`, { B: 2 }],
  ['stops after the last repeat', `
  setup: { steps: { 1: { flow: inner, retries: 1 } }, finally: [${give('Finally')}] }
  inner: { steps: { 1: ${give('A')}, 2: ${give('B')} } }`, { B: 2 }],
])('does what a flow run does when it %s', async (_name, flows, refused) => {
  await publish(flows)
  refusals = { ...refused }
  const { success } = await (await Project.load(directory)).runFlow('setup', {}, { org: 'admin@example.com' })
  const expected = trace
  expect(await install({ ...refused })).toEqual({ state: success ? 'done' : 'failed', trace: expected })
})

it('starts the flows around a failed step again when it continues, and keeps the steps that are done', async () => {
  await publish(hooks)
  expect((await install({ B: 1 })).trace).toEqual(['Start', 'One', 'InnerStart', 'A', 'B', 'InnerFinally', 'Failure', 'Failure2', 'Finally'])
  expect(await install()).toEqual({ state: 'done', trace: ['Start', 'InnerStart', 'B', 'InnerFinally', 'Three', 'Success', 'Finally'] })
  expect(await install()).toEqual({ state: 'done', trace: [] })
})

it('passes over an ignored failure when it continues', async () => {
  await publish(`
  setup: { steps: { 1: { flow: inner, ignore_failure: true }, 2: ${apex('Once', ', ignore_failure: true')}, 3: ${give('Three')} } }
  inner: { steps: { 1: ${give('A')}, 2: ${give('B')} } }`)
  expect(await install({ A: 1, Once: 1, Three: 1 })).toEqual({ state: 'failed', trace: ['A', 'Once', 'Three'] })
  expect(await install()).toEqual({ state: 'done', trace: ['Three'] })
})

it('continues where a crash stopped it, inside the hooks for a failure too', async () => {
  await publish(hooks)
  await install({ B: 1 })
  const text = await readFile(await log(), 'utf8')
  const lines = text.trimEnd().split('\n')
  const upTo = (step: string, type: string) => lines.findIndex(line => line.includes(`"${type}"`) && line.includes(`"step":"${step}"`)) + 1

  // It died after the step failed, before it had run every hook.
  await writeFile(await log(), lines.slice(0, upTo('on_failure/1', 'step-done')).join('\n') + '\n')
  expect(await install()).toEqual({ state: 'done', trace: ['Start', 'InnerStart', 'B', 'InnerFinally', 'Three', 'Success', 'Finally'] })

  // It died between two steps. The hooks that ran at the start of the flows still hold.
  await writeFile(await log(), lines.slice(0, upTo('2/1', 'step-done')).join('\n') + '\n')
  expect(await install()).toEqual({ state: 'done', trace: ['B', 'InnerFinally', 'Three', 'Success', 'Finally'] })
})

it('runs no hook and ignores nothing when someone stops the install', async () => {
  await publish(`
  setup: { finally: [${give('Finally')}], steps: { 1: ${give('One', ', ignore_failure: true, retries: 3')}, 2: ${give('Two')} } }`)
  const stop = new AbortController()
  const guard: RequestGuard = { name: 'stop', order: 50, appliesTo: request => request.path.endsWith('/query'), before: async () => stop.abort() }
  await expect(installRelease(release(), { org: 'admin@example.com', guards: [guard], signal: stop.signal })).resolves.toMatchObject({ state: 'failed', step: '1' })
  expect(lock).toMatchObject({ taken: 1, held: undefined })
  expect(await install()).toEqual({ state: 'done', trace: ['One', 'Two', 'Finally'] })
})

it('waits for a person after Apex that failed while it ran, and not after Apex that Salesforce refused', async () => {
  await publish(`\n  setup: { steps: { 1: ${apex('Once')}, 2: ${give('Two')} } }`)
  expect(await install({ Once: 1 })).toEqual({ state: 'failed', trace: ['Once'] })
  thrown = 'Once'
  await expect(installRelease(release(), { org: 'admin@example.com' })).resolves.toMatchObject({ state: 'interrupted', step: '1', message: expect.stringMatching(/then failed.*No sales team/s) })
  thrown = undefined
  expect(await install()).toEqual({ state: 'interrupted', trace: [] })
  await settleStep(release(), { org: 'admin@example.com', step: '1', done: false, reason: 'It called nothing.' })
  expect(await install()).toEqual({ state: 'done', trace: ['Once', 'Two'] })
})

it('refuses to repeat a task that could change the org twice, and says why', async () => {
  const inner = `inner: { steps: { 1: ${apex('x')} } }`
  for (const [steps, reason] of [
    [`steps: { 1: ${apex('x', ', retries: 1')} }`, 'retries'], [`steps: { 1: { flow: inner, retries: 1 } }`, 'retries'],
    [`finally: [${apex('x')}], steps: { 1: ${give('One')} }`, 'finally'], [`on_start: [{ flow: inner }], steps: { 1: ${give('One')} }`, 'on_start'],
  ]) {
    await expect(publish(`\n  setup: { ${steps} }\n  ${inner}`)).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE', message: expect.stringMatching(new RegExp(`${reason}.*twice`)) })
  }
})

it('lets one install at a time into an org, from two copies of a release', async () => {
  await publish(`\n  setup: { steps: { 1: ${give('One')} } }`)
  const copy = join(directory, 'copy')
  await cp(release(), copy, { recursive: true })
  const take = OrgLock.take.bind(OrgLock)
  vi.spyOn(OrgLock, 'take').mockImplementation((org, settings) => take(org, { ...settings, times: { refresh: 50, stale: 900 } }))
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  const { promise: started, resolve: start } = Promise.withResolvers<void>()
  const hold: RequestGuard = { name: 'hold', order: 50, appliesTo: request => request.path.includes('/composite/sobjects'), before: () => { start(); return held } }
  const first = installRelease(release(), { org: 'admin@example.com', guards: [hold] })
  await started
  await expect(installRelease(copy, { org: 'admin@example.com' })).rejects.toMatchObject({ code: 'INSTALL_RUNNING' })
  expect((await openRelease(copy)).digest).toBe((await openRelease(release())).digest)
  letGo()
  expect(await first).toEqual({ state: 'done' })
  expect(lock.held).toBeUndefined()
  expect(await installRelease(copy, { org: 'admin@example.com' })).toEqual({ state: 'done' })
})

it('takes over at once the lock that its own crash left', async () => {
  await publish(`\n  setup: { steps: { 1: ${give('One')} } }`)
  await install({ One: 1 })
  lock.held = { Id: `1dc${lock.taken}`, SystemModstamp: '0' }
  expect(await install()).toEqual({ state: 'done', trace: ['One'] })
  expect(lock).toMatchObject({ taken: 2, held: undefined })
})
