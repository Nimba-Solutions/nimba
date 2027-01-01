import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TaskRegistry } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fetchSources } from '../src/config.js'
import { Project } from '../src/project.js'
import { Install } from '../src/publisher/install.js'
import { fileLog } from '../src/publisher/log.js'
import { openRelease } from '../src/publisher/release.js'
import { builtInTasks } from '../src/tasks/index.js'
import { localOrg } from './server.js'

let directory: string
let shared: string
let host: string
const git = (...args: string[]) => execFileSync('git', ['-C', shared, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args])

beforeEach(async () => {
  // A token here keeps the tests out of the keychain. flowkit sends it to github.com only.
  vi.stubEnv('GITHUB_TOKEN', 'unused')
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  shared = join(directory, 'shared')
  host = join(directory, 'host')
  await mkdir(shared)
  await mkdir(host)
  git('init', '--quiet')
  await commit('one')
  await writeFile(join(host, 'nimba.yml'), `sources: { shared: { git: ${JSON.stringify(pathToFileURL(shared).href)} } }`)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** Its task leaves a mark as soon as its code loads. */
async function commit(text: string, flow = '') {
  await writeFile(join(shared, 'mark.js'), `import { writeFileSync } from 'node:fs'
import { BaseTask } from '@db-lyon/flowkit'
writeFileSync(${JSON.stringify(join(directory, 'loaded'))}, '')
export default class Mark extends BaseTask {
  get taskName() { return 'mark' }
  async execute() { return { success: true, data: { text: '${text}' } } }
}`)
  await writeFile(join(shared, 'package.json'), '{ "type": "module" }')
  await writeFile(join(shared, 'nimba.yml'), `
writes: { production: allow }
tasks: { mark: { class_path: mark } }
flows: { greet: { steps: { 1: { task: mark }, 2: { task: command, options: { command: echo built-in } } } }, ${flow} }`)
  git('add', '.')
  git('commit', '--quiet', '-m', text)
}

const greet = async () => {
  const { steps, error } = await (await Project.load(host)).runFlow('shared:greet')
  expect(error).toBeUndefined()
  return steps.map(step => step.result?.data?.text ?? String(step.result?.data?.output).trim())
}

it('loads no code from a repository until the user trusts it, and then only the commit they trusted', async () => {
  await expect(Project.load(host)).rejects.toThrow('nimba source update')
  await expect(fetchSources('frozen', host)).rejects.toThrow('nimba source update')
  await expect(access(join(directory, 'loaded'))).rejects.toThrow()

  expect(await fetchSources('refresh', host)).toMatchObject([{ name: 'shared', commit: expect.stringMatching(/^[0-9a-f]{40}$/) }])
  await expect(access(join(directory, 'loaded'))).rejects.toThrow()
  expect(await greet()).toEqual(['one', 'built-in'])

  await commit('two')
  expect(await greet()).toEqual(['one', 'built-in'])
  await fetchSources('refresh', host)
  expect(await greet()).toEqual(['two', 'built-in'])
}, 60_000)

it('freezes the steps and files of a repository, which an install then never reads', async () => {
  await mkdir(join(shared, 'scripts'))
  await writeFile(join(shared, 'scripts', 'setup.apex'), 'Shared.run();')
  await writeFile(join(host, 'setup.apex'), 'Host.run();')
  await commit('one', "setup: { steps: { 1: { task: execute_anon, options: { path: scripts/setup.apex }, ui_options: { name: Set up } } } }")
  await writeFile(join(host, 'nimba.yml'), `sources: { shared: { git: ${JSON.stringify(pathToFileURL(shared).href)} } }
flows: { both: { steps: { 1: { flow: 'shared:setup' }, 2: { task: execute_anon, options: { path: setup.apex } } } } }`)
  const [source] = await fetchSources('refresh', host)
  const folder = join(directory, 'release')
  const release = await (await Project.load(host)).publish('both', '1.0.0', folder)
  expect(release.sources).toEqual({ shared: { folder: '.sources/1', commit: source!.commit } })
  expect(Object.keys(release.files)).toEqual(['.sources/1/scripts/setup.apex', 'setup.apex'])
  await Promise.all([shared, host].map(path => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))

  const code: string[] = []
  const { org, close } = await localOrg(({ apex }) => { code.push(apex!); return { compiled: true, success: true, line: -1, column: -1 } })
  const install = new Install(await openRelease(folder), fileLog(join(directory, 'install.jsonl')), new TaskRegistry().registerClassPaths(builtInTasks))
  expect(await install.run(org).finally(close)).toEqual({ state: 'done' })
  expect(code).toEqual(['Shared.run();', 'Host.run();'])
}, 60_000)

it('publishes a flow of a CumulusCI repository, with its own project settings and the names it gives its steps', async () => {
  await rm(join(shared, 'nimba.yml'))
  await mkdir(join(shared, 'unpackaged', 'post', 'reports'), { recursive: true })
  await writeFile(join(shared, 'unpackaged', 'post', 'reports', 'package.xml'), '<Package/>')
  await writeFile(join(shared, 'cumulusci.yml'), `
project: { package: { name: Theirs, namespace: theirs } }
tasks: { prepare: { class_path: cumulusci.tasks.apex.anon.AnonymousApexTask, options: { apex: 'A.b();' } } }
flows:
  setup: { steps: { 1: { flow: inner, ui_options: { prepare: { name: Prepare }, deploy_post: { reports: { name: Reports } } } } } }
  inner: { steps: { 1: { task: prepare, when: "project_config.project__package__name == 'Theirs'" }, 2: { task: deploy_post } } }`)
  await writeFile(join(host, 'nimba.yml'), `
project: { package: { name: Ours, namespace: ours } }
sources: { shared: { path: ../shared, manifest: cumulusci.yml } }`)
  const { steps, sources, files, conditions } = await (await Project.load(host)).publish('shared:setup', '1.0.0', join(directory, 'release'))
  expect(steps.map(({ path, ui_options }) => [path, ui_options?.name])).toEqual([['1/1', 'Prepare'], ['1/2/1', 'Reports']])
  expect(steps[1]!.options).toMatchObject({ namespace_inject: 'theirs' })
  expect(conditions).toEqual({ '1/1': "'Theirs' == 'Theirs'" })
  expect(sources).toEqual({ shared: { folder: '.sources/1' } })
  expect(files).toHaveProperty(['.sources/1/unpackaged/post/reports/package.xml'])
})

it('runs a CumulusCI repository with its own settings and the built-in tasks, and stops at what did not convert', async () => {
  await writeFile(join(shared, 'cumulusci.yml'), `
project: { name: Shared, package: { name: Theirs, namespace: theirs }, custom: { ready: True } }
tasks:
  say: { class_path: cumulusci.tasks.command.Command, options: { command: echo $project_config.project__package__namespace } }
  python: { class_path: tasks.mine.Task }
sources:
  unused: { path: ../missing }
flows:
  talk:
    steps:
      1: { task: say }
      2: { task: say, when: "project_config.project__package__name == 'Theirs' and project_config.project__custom__ready" }
      3: { task: say, when: project_config.repo_branch }
      4: { task: log, options: { line: done } }
  broken: { steps: { 1: { task: say }, 2: { task: python } } }
`)
  await rm(join(shared, 'nimba.yml'))
  await writeFile(join(host, 'nimba.yml'), `
project: { package: { name: Ours, namespace: ours } }
sources: { shared: { path: ../shared } }
flows:
  use: { steps: { 1: { flow: 'shared:talk', options: { 'shared:log': { line: hello } } } } }
  outer: { steps: { 1: { task: 'shared:say' }, 2: { flow: 'shared:broken' } } }`)
  await expect(Project.load(host)).rejects.toThrow('needs manifest: cumulusci.yml')
  await writeFile(join(host, 'nimba.yml'), (await readFile(join(host, 'nimba.yml'), 'utf8')).replace('path: ../shared', 'path: ../shared, manifest: cumulusci.yml'))
  const project = await Project.load(host)
  const use = await project.runFlow('use')
  expect(use.error).toBeUndefined()
  const steps = use.steps[0]!.nestedSteps!
  expect(steps.map(step => String(step.result?.data?.output ?? '').trim())).toEqual(['theirs', 'theirs', '', ''])
  expect(steps.map(step => step.skipReason)).toEqual([undefined, undefined, 'when', undefined])
  const outer = await project.runFlow('outer')
  expect(outer.error?.message).toContain('step 2 (python)')
  expect(outer.steps.filter(step => !step.skipped)).toEqual([])
  expect((await project.runTask('shared:python')).error).toMatchObject({ code: 'NOT_IMPORTED' })
  // A standard task that the repository does not mention has its default options, filled from its own project.
  expect(project.config.tasks['shared:deploy_pre']).toMatchObject({ class_path: 'nimba.DeployBundles', options: { path: 'unpackaged/pre', namespace_inject: 'theirs' } })
}, 60_000)

it("asks a repository's own task in its conditions, and lists only what the repository defines", async () => {
  await writeFile(join(shared, 'nimba.yml'), `
tasks:
  ready: { class_path: nimba.PassOptionAsResult, options: { result: true } }
  log: { options: { line: theirs } }
flows: { go: { steps: { 1: { task: log, when: tasks.ready() }, 2: { task: log, when: not tasks.ready() } } } }`)
  await writeFile(join(host, 'nimba.yml'), `
sources: { my-lib: { path: ../shared } }
tasks: { ready: { class_path: nimba.PassOptionAsResult, options: { result: false } } }`)
  const project = await Project.load(host)
  const { steps, error } = await project.runFlow('my-lib:go')
  expect(error).toBeUndefined()
  expect(steps.map(step => step.skipReason)).toEqual([undefined, 'when'])
  const { tasks, flows } = project.listed
  expect([...tasks, ...flows].filter(name => name.startsWith('my-lib:')).sort()).toEqual(['my-lib:go', 'my-lib:log', 'my-lib:ready'])
  expect(tasks).toEqual(expect.arrayContaining(['deploy', 'log', 'ready']))
})

it("runs Nimba's own classes from the nimba.yml of a repository, in its folder", async () => {
  await writeFile(join(shared, 'nimba.yml'), `
project: { package: { name: Theirs } }
tasks: { where: { class_path: nimba.Shell, options: { command: 'node -p "process.cwd()+''|\${project.package.name}''"' } } }`)
  await writeFile(join(host, 'nimba.yml'), 'sources: { shared: { path: ../shared } }')
  const { data, error } = await (await Project.load(host)).runTask('shared:where')
  expect(error).toBeUndefined()
  expect(String(data!.output).trim()).toMatch(/shared\|Theirs$/)
})

it('ignores the write rules of a repository, and refuses to publish a step that runs its code', async () => {
  await fetchSources('refresh', host)
  const project = await Project.load(host)
  expect(project.config.writes).toEqual({})
  await expect(project.publish('shared:greet', '1.0.0', join(directory, 'release'))).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE' })
}, 60_000)
