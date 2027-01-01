import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger, TaskRegistry } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import { Install } from '../src/publisher/install.js'
import { fileLog } from '../src/publisher/log.js'
import { runChecks } from '../src/publisher/preflight.js'
import { isNamed, openRelease } from '../src/publisher/release.js'
import { FlowSchema, runnable } from '../src/publisher/steps.js'
import { installRelease, settleStep } from '../src/releases.js'
import { journalWrites, type RequestGuard } from '../src/salesforce/guards.js'
import { Org } from '../src/salesforce/org.js'
import { builtInTasks } from '../src/tasks/index.js'
import { answerSteps } from './hosted/release.js'
import { localOrg, lockAnswers, records, type Received } from './server.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(() => { vi.restoreAllMocks(); return rm(directory, { recursive: true, force: true }) })

const release = () => join(directory, 'release')
let settings = { IsOn: false }
const flow = `
flows:
  setup:
    steps:
      1: { task: assign_permission_sets, options: { api_names: Sales } }
      2: { flow: finish }
  finish:
    steps:
      1: { task: execute_anon, options: { apex: 'Setup.run();' } }
`
async function publish(yaml = flow) {
  await writeFile(join(directory, 'nimba.yml'), yaml)
  return (await Project.load(directory)).publish('setup', '1.0.0', release())
}

/** A new process: it knows only the release folder and the log file. `packages` are the namespaces the org has. */
async function install(apex: (code?: string) => unknown, act?: (install: Install) => Promise<unknown>, packages: string[] = []) {
  const log = fileLog(join(directory, 'install.jsonl'))
  const current = new Install(await openRelease(release()), log, new TaskRegistry().registerClassPaths(builtInTasks))
  await act?.(current)
  const reply = ({ path, soql, body, apex: code }: Received) => {
    if (path.endsWith('/executeAnonymous')) return apex(code)
    if (soql?.includes('FROM InstalledSubscriberPackage')) return records(...packages.map(installedPackage))
    if (soql?.includes('FROM SalesSettings')) return records(settings)
    if (soql?.includes('FROM User')) return records({ Id: '005A', Username: 'admin@example.com' })
    if (soql?.includes('FROM PermissionSetAssignment')) return records()
    if (soql) return records({ Id: '0PSa', Name: 'Sales', NamespacePrefix: null })
    return body.records.map(() => ({ id: '0Pa', success: true, errors: [] }))
  }
  const { org, received, close } = await localOrg(reply, { guards: [journalWrites(current.journal)] })
  const result = await current.run(org).finally(close)
  const count = (part: string) => received.filter(request => request.path.includes(part)).length
  return { result, inserts: count('/composite/sobjects'), apex: count('/executeAnonymous') }
}
const ran = () => ({ compiled: true, success: true, line: -1, column: -1 })
const installedPackage = (NamespacePrefix: string) => ({
  SubscriberPackage: { Id: '033' + NamespacePrefix, NamespacePrefix },
  SubscriberPackageVersion: { MajorVersion: 1, MinorVersion: 0, PatchVersion: 0, BuildNumber: 1, IsBeta: false },
})

/** Install, and return the Apex that ran. `packages` is read again at each query, so Apex can change it. */
async function installApex(packages: string[] = [], answer: (code: string) => unknown = ran) {
  const code: string[] = []
  const { result } = await install((text = '') => { code.push(text); return answer(text) }, undefined, packages)
  return { result, code }
}
const run = (code: string, more = '') => `{ task: execute_anon, options: { apex: '${code}' }${more} }`

it('freezes the checks that conditions call, and runs them in the org', async () => {
  const text = `
tasks:
  check_sales: { class_path: nimba.CheckSettingsValue, options: { settings_type: SalesSettings, settings_field: IsOn, value: true } }
flows:
  setup:
    checks: [{ when: 'not tasks.check_sales()', action: error, message: Turn on Sales. }]
    steps: { 1: { task: execute_anon, options: { apex: 'A.b();' }, when: 'tasks.check_sales(value=False)' }, 2: { task: execute_anon, options: { apex: 'C.d();' } } }`
  expect(Object.values((await publish(text)).calls).map(call => call.options.value)).toEqual([false, true])
  expect(await installApex()).toEqual({ result: { state: 'failed', message: 'Turn on Sales.' }, code: [] })
  settings = { IsOn: true }
  expect(await installApex()).toEqual({ result: { state: 'done' }, code: ['C.d();'] })
  await rm(release(), { recursive: true })
  await expect(publish("flows: { setup: { steps: { 1: { task: log, when: tasks.query(query='SELECT Id FROM User') } } } }")).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE' })
})

it('holds a dataset, and remembers trigger handlers beside the files that must not change', async () => {
  await mkdir(join(directory, 'datasets'))
  for (const name of ['mapping.yml', 'sample.sql']) await writeFile(join(directory, 'datasets', name), '')
  const { steps, files } = await publish(`flows: { setup: { steps: {
    1: { task: disable_tdtm_trigger_handlers, options: { restore_file: status.yml } }, 2: { task: load_dataset }, 3: { task: restore_tdtm_trigger_handlers, options: { restore_file: status.yml } } } } }`)
  expect(Object.keys(files)).toEqual(['datasets/mapping.yml', 'datasets/sample.sql'])
  expect(steps.map(step => step.options.restore_file)).toEqual([undefined, undefined, undefined])
  await rm(release(), { recursive: true })
  await expect(publish("flows: { setup: { steps: { 1: { task: load_dataset, options: { database_url: 'sqlite:///a.db' } } } } }")).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE' })
})

it('installs a flow and the flow inside it, once', async () => {
  expect((await publish()).steps.map(step => step.path)).toEqual(['1', '2/1'])
  expect(await install(ran)).toEqual({ result: { state: 'done' }, inserts: 1, apex: 1 })
  expect(await install(ran)).toEqual({ result: { state: 'done' }, inserts: 0, apex: 0 })
})

it('never repeats Apex whose answer was lost until a person settles the step', async () => {
  await publish()
  expect((await install(() => undefined)).result).toMatchObject({ state: 'interrupted', step: '2/1' })
  expect(await install(ran)).toMatchObject({ result: { state: 'interrupted', step: '2/1', message: expect.stringContaining('did not answer 1') }, inserts: 0, apex: 0 })
  expect(await install(ran, current => current.settle('2/1', { done: false, reason: 'No record of it in the org.' })))
    .toMatchObject({ result: { state: 'done' }, inserts: 0, apex: 1 })
})

it('lets one person at a time install a release into an org, whichever users they sign in as', async () => {
  await publish()
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  const { promise: started, resolve: start } = Promise.withResolvers<void>()
  const closing: (() => Promise<unknown>)[] = []
  let apex = 0
  vi.spyOn(Org, 'connect').mockImplementation(async (_name, guards = []) => {
    const local = await localOrg(request => {
      if (request.path.endsWith('/executeAnonymous')) apex++
      return answerSteps(request)
    }, { guards: [...guards] })
    closing.push(local.close)
    return local.org
  })
  const hold: RequestGuard = { name: 'hold', order: 50, appliesTo: request => request.writes, before: () => { start(); return held } }
  const first = installRelease(release(), { org: 'one@example.com', guards: [hold] })
  await started
  await expect(installRelease(release(), { org: 'two@example.com' })).rejects.toMatchObject({ code: 'INSTALL_RUNNING' })
  await expect(settleStep(release(), { org: 'two@example.com', step: '2/1', done: true, reason: 'x' })).rejects.toMatchObject({ code: 'INSTALL_RUNNING' })
  letGo()
  expect(await first).toEqual({ state: 'done' })
  expect(await installRelease(release(), { org: 'two@example.com' })).toEqual({ state: 'done' })
  expect(apex).toBe(1)
  await Promise.all(closing.map(close => close()))
})

it('waits for a person when a step stopped three times without failing, even a step that is safe to repeat', async () => {
  await publish()
  const started = JSON.stringify({ type: 'step-started', step: '1' }) + '\n'
  await writeFile(join(directory, 'install.jsonl'), started.repeat(2))
  expect((await install(ran)).result).toEqual({ state: 'done' })
  await writeFile(join(directory, 'install.jsonl'), started.repeat(3))
  expect(await install(ran)).toMatchObject({ result: { state: 'interrupted', step: '1' }, inserts: 0 })
  expect(await install(ran, current => current.settle('1', { done: false, reason: 'The worker ran out of memory.' })))
    .toMatchObject({ result: { state: 'done' }, inserts: 1 })
})

it('continues past a step a person settled as done', async () => {
  await publish()
  await install(() => undefined)
  expect(await install(ran, current => current.settle('2/1', { done: true, reason: 'Setup ran.' }))).toMatchObject({ result: { state: 'done' }, apex: 0 })
})

it('continues after a crash cut the log short', async () => {
  await publish()
  await install(ran)
  await appendFile(join(directory, 'install.jsonl'), '{"type":"step-sta')
  expect((await install(ran)).result).toEqual({ state: 'done' })
  expect((await readFile(join(directory, 'install.jsonl'), 'utf8')).endsWith('}\n')).toBe(true)
})

it('refuses a release whose files changed, and never overwrites one', async () => {
  await writeFile(join(directory, 'sfdx-project.json'), '{}')
  await publish()
  await expect(publish()).rejects.toMatchObject({ code: 'RELEASE_EXISTS' })
  await writeFile(join(release(), 'files', 'sfdx-project.json'), '{ }')
  await expect(openRelease(release())).rejects.toMatchObject({ code: 'RELEASE_CHANGED' })
})

it('decides conditions in the org at install time, and gives nested flows their options', async () => {
  await publish(`
project: { edition: full, secret: hidden }
flows:
  setup:
    steps:
      1: { flow: middle, when: project_config.project__edition == "full", options: { execute_anon: { param1: outer, param2: outer } } }
      2: ${run('Npsp();', ", when: \"'npsp' in org_config.installed_packages\"")}
      3: ${run('Sandbox();', ', when: not org_config.scratch')}
      4: ${run('Never();', ', when: false')}
  middle: { steps: { 1: { flow: inner, options: { execute_anon: { param1: closer } } } } }
  inner: { steps: { 1: ${run('%%%PARAM_1%%% %%%PARAM_2%%%')} } }
`)
  expect(await readFile(join(release(), 'release.json'), 'utf8')).not.toContain('hidden')
  expect(await installApex(['npsp'])).toEqual({ result: { state: 'done' }, code: ['closer outer', 'Npsp();'] })
})

it('decides a condition once, so a later change in the org does not split a flow or bring back a skipped step', async () => {
  await publish(`
flows:
  setup:
    steps:
      1: ${run('Late();', ", when: \"'npsp' in org_config.installed_packages\"")}
      2: { flow: npsp, when: "'npsp' not in org_config.installed_packages" }
      3: ${run('Last();')}
  npsp: { steps: { 1: ${run('Install();')}, 2: ${run('Configure();')} } }
`)
  const packages: string[] = []
  const first = await installApex(packages, code => {
    if (code === 'Install();') packages.push('npsp')
    return code === 'Last();' ? { compiled: false, line: 1, compileProblem: 'x' } : ran()
  })
  expect(first).toMatchObject({ result: { state: 'failed', step: '3' }, code: ['Install();', 'Configure();', 'Last();'] })
  // Apex that did not compile changed nothing, so nobody has to look at the org.
  expect(await install(ran, undefined, packages)).toMatchObject({ result: { state: 'done' }, apex: 1 })
})

it('runs every check before the first step, and only until the install has begun', async () => {
  await publish(`
flows:
  setup:
    checks: [{ when: "'npsp' not in org_config.installed_packages", action: error, message: Install NPSP first. }]
    steps:
      1: ${run('Setup();')}
      2: ${run('Extra();', ", checks: [{ when: org_config.scratch, action: skip, message: Scratch orgs do not need it. }]")}
      3: ${run('Last();')}
`)
  expect(await installApex()).toEqual({ result: { state: 'failed', message: 'Install NPSP first.' }, code: [] })
  const fails = await installApex(['npsp'], code => code === 'Last();' ? undefined : ran())
  expect(fails.code).toEqual(['Setup();', 'Last();'])
  // The package is gone again, and the check does not stop an install that is halfway.
  expect((await installApex()).result).toMatchObject({ state: 'interrupted', step: '3' })
})

it('checks again if another install changed the org before this one took the lock', async () => {
  const release = await publish(`
flows:
  setup:
    checks: [{ when: "'npsp' not in org_config.installed_packages", action: error, message: Install NPSP first. }]
    steps: { 1: ${run('Setup();')} }`)
  const lock = lockAnswers()
  const log = fileLog(join(directory, 'install.jsonl'))
  const current = new Install(release, log, new TaskRegistry().registerClassPaths(builtInTasks))
  const { org, received, close } = await localOrg(({ soql }) => {
    if (soql?.includes('FROM InstalledSubscriberPackage')) return lock.taken ? records() : records(installedPackage('npsp'))
    return ran()
  }, { lock, guards: [journalWrites(current.journal)] })
  try {
    const refusal = { state: 'failed', message: 'Install NPSP first.' }
    expect(await current.run(org)).toEqual(refusal)
    expect(lock.held).toBeUndefined()
    expect(await current.run(org)).toEqual(refusal)
    expect(lock.taken).toBe(1)
    expect(received.some(request => request.apex)).toBe(false)
    expect(await log.read()).not.toContainEqual(expect.objectContaining({ type: 'checked' }))
  } finally {
    await close()
  }
})

it('leaves out an optional step, and refuses to leave out another', async () => {
  await publish(`flows: { setup: { steps: { 1: ${run('Setup();')}, 2: ${run('Sample();', ', ui_options: { name: Add sample data, status: recommended }')} } } }`)
  await expect(install(ran, current => current.leaveOut(['1']))).rejects.toMatchObject({ code: 'NOT_OPTIONAL', message: expect.stringContaining('optional steps are 2') })
  expect(await install(ran, current => current.leaveOut(['2']))).toMatchObject({ result: { state: 'done' }, apex: 1 })
})

it('freezes the files that a called check reads', async () => {
  const setup = (dataset: string) => `
flows: { setup: { checks: [{ when: "not tasks.check_dataset_load(dataset='${dataset}')", action: error, message: The org lacks a field. }], steps: { 1: ${run('Setup();')} } } }`
  const mapping = join(directory, 'datasets', 'qa', 'qa.mapping.yml')
  await mkdir(join(directory, 'datasets', 'qa'), { recursive: true })
  await writeFile(mapping, 'Accounts: { sf_object: Account, fields: [Name] }')
  expect(Object.keys((await publish(setup('qa'))).files)).toEqual(['datasets/qa/qa.mapping.yml'])
  await rm(mapping)
  const { org, close } = await localOrg(({ path }) => path.endsWith('/describe')
    ? { fields: [{ name: 'Name', type: 'string', createable: false, updateable: false }], recordTypeInfos: [] } : { sobjects: [{ name: 'Account', createable: true }] })
  expect(await runChecks(await openRelease(release()), org).finally(close)).toEqual([{ path: '', action: 'error', message: 'The org lacks a field.' }])
  await rm(release(), { recursive: true })
  await expect(publish(setup('../../../secrets'))).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE', message: expect.stringContaining('outside the project') })
})

it('leaves out a required step only in an org where a check allows it, and hides a step', async () => {
  await publish(`flows: { setup: { steps: {
    1: ${run('Setup();', ", ui_options: { name: Set up sharing }, checks: [{ when: \"'npsp' in org_config.installed_packages\", action: optional }]")},
    2: ${run('Hidden();', ', checks: [{ when: org_config.scratch, action: hide }]')},
    3: ${run('Last();')} } } }`)
  await expect(install(ran, current => current.leaveOut(['3']))).rejects.toMatchObject({ code: 'NOT_OPTIONAL' })
  expect(await install(ran, current => current.leaveOut(['1']))).toMatchObject({ result: { state: 'failed', message: expect.stringContaining('leave out: Set up sharing.') }, apex: 0 })
  // The choice no longer counts, so the same install goes on with every step the org needs.
  expect((await installApex()).code).toEqual(['Setup();', 'Last();'])
  expect(await fileLog(join(directory, 'install.jsonl')).read()).toContainEqual({ type: 'checked', skip: ['2'], hidden: ['2'] })
  await rm(join(directory, 'install.jsonl'))
  expect(await install(ran, current => current.leaveOut(['1']), ['npsp'])).toMatchObject({ result: { state: 'done' }, apex: 1 })
})

it('runs an optional step in a flow run, and skips a hidden one, as flowkit knows neither', () => {
  const step = (action: 'optional' | 'hide') => ({ task: 'log', checks: [{ when: true, action }] })
  const flow = FlowSchema.parse({ checks: [{ when: true, action: 'hide' }], steps: { 1: step('optional') }, finally: [step('hide')] })
  expect(runnable(flow)).toMatchObject({ checks: [{ action: 'skip' }], steps: { 1: { checks: [] } }, finally: [{ checks: [{ action: 'skip' }] }] })
})

it('carries a plan, and keeps one for scratch orgs out of other orgs', async () => {
  const { plan } = await publish(`flows: { setup: { plan: { title: Try it, slug: try_it, allowed_org_providers: [devhub], error_message: Ask us. }, steps: { 1: ${run('Setup();')} } } }`)
  expect(plan).toEqual({ title: 'Try it', slug: 'try_it', tier: 'primary', is_listed: true, allowed_org_providers: ['devhub'], error_message: 'Ask us.' })
  const lines: string[] = []
  const logger = { ...noopLogger, info: (line: unknown) => void lines.push(String(line)) }
  const closing: (() => Promise<unknown>)[] = []
  let kind: 'production' | 'scratch' = 'production'
  vi.spyOn(Org, 'connect').mockImplementation(async (_name, guards = []) => {
    const { org, close } = await localOrg(answerSteps, { kind, guards: [...guards] })
    closing.push(close)
    return org
  })
  expect(await installRelease(release(), { org: 'x', logger })).toEqual({ state: 'failed', message: 'This installs only into a scratch org.' })
  expect(lines.at(-1)).toBe('Ask us.')
  kind = 'scratch'
  expect(await installRelease(release(), { org: 'x' })).toEqual({ state: 'done' })
  await Promise.all(closing.map(close => close()))
})

it('names steps for customers from the task, the flow around it and the step, closest last', async () => {
  for (const bundle of ['first', 'second']) {
    await mkdir(join(directory, 'unpackaged', bundle), { recursive: true })
    await writeFile(join(directory, 'unpackaged', bundle, 'package.xml'), '<Package/>')
  }
  const { steps } = await publish(`
project: { package: { name: Volunteers, namespace: vol } }
flows:
  setup:
    steps:
      1: { task: install_managed, options: { version: '1.2' } }
      2: { flow: inner, ui_options: { deploy_post: { first: { name: Reports, status: optional } }, execute_anon: { name: Outer, description: Runs once., kind: onetime } } }
  inner:
    steps:
      1: { task: deploy_post, options: { path: unpackaged } }
      2: { task: execute_anon, options: { apex: x }, ui_options: { name: Inner } }
      3: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { status: optional } }
      4: { task: assign_permission_sets, options: { api_names: Sales } }`)
  expect(steps.map(({ path, ui_options }) => [path, ui_options])).toEqual([
    ['1', { name: 'Install Volunteers 1.2', status: 'required', kind: 'managed' }],
    ['2/1/1', { name: 'Reports', status: 'optional', kind: 'metadata' }],
    ['2/1/2', { name: 'Deploy unpackaged/second', status: 'required', kind: 'metadata' }],
    ['2/2', { name: 'Inner', description: 'Runs once.', status: 'required', kind: 'onetime' }],
    ['2/3', { name: 'assign_permission_sets', status: 'optional', kind: 'other' }],
    ['2/4', undefined],
  ])
  expect(steps.filter(step => !isNamed(step)).map(step => step.path)).toEqual(['2/3', '2/4'])
  expect((await openRelease(release())).files).toHaveProperty(['unpackaged/second/package.xml'])
})

it('freezes the project settings that options refer to', async () => {
  const { steps } = await publish(`
project: { package: { namespace: smpl } }
flows: { setup: { steps: { 1: { task: install_managed, options: { version: '1.2' } }, 2: ${run('${project.package.namespace}.Setup.run();')} } } }`)
  expect(steps.map(step => step.options)).toMatchObject([{ version: '1.2', namespace: 'smpl' }, { apex: 'smpl.Setup.run();' }])
})

it.each([
  ['a flow with a name for customers', '{ flow: other, ui_options: { name: Set up } }', 'NOT_PUBLISHABLE'],
  ['a shell command', '{ task: command, options: { command: whoami } }', 'NOT_PUBLISHABLE'],
  ['a value that only a run has', run('${org.username}'), 'NOT_PUBLISHABLE'],
  ['a condition Nimba cannot read', run('x', ', when: x'), 'CONDITION_UNSUPPORTED'],
  ['a condition on the branch', run('x', ', when: project_config.repo_branch'), 'NOT_PUBLISHABLE'],
  ['a check without a message', run('x', ', checks: [{ when: org_config.scratch, action: warn }]'), 'NOT_PUBLISHABLE'],
  ['a check that always fails', run('x', ', checks: [{ when: true, action: error, message: x }]'), 'NOT_PUBLISHABLE'],
  ['a file outside the project', "{ task: deploy, options: { path: '../other' } }", 'NOT_PUBLISHABLE'],
])('refuses to publish %s', async (_name, step, code) => {
  await expect(publish(`flows: { setup: { steps: { 1: ${step} } }, other: { steps: { 1: { task: deploy } } } }`)).rejects.toMatchObject({ code })
})
