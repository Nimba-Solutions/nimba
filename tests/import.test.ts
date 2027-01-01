import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRawYaml, resolveReferences } from '@db-lyon/flowkit'
import yaml from 'js-yaml'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { standardResolutions } from '../src/github/resolution.js'
import { classes } from '../src/import/classes.js'
import { overStandard } from '../src/import/cumulusci.js'
import { importProject, readManifest, standardFlows } from '../src/import/index.js'
import { standardSteps } from '../src/import/standard-steps.js'
import { Project } from '../src/project.js'
import { builtInTasks } from '../src/tasks/index.js'

const fixture = join(import.meta.dirname, 'fixtures', 'cumulusci.yml')
let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await cp(fixture, join(directory, 'cumulusci.yml'))
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const imported = async () => {
  const { omissions } = importProject(directory)
  const reason = (kind: string, name: string) => omissions.filter(item => item.kind === kind && item.name === name).map(item => item.reason).join('\n')
  return { project: await Project.load(directory), omissions, reason }
}

it('imports a flow that runs with the same options, conditions and skipped steps', async () => {
  const result = await (await imported()).project.runFlow('greet')
  expect(result.error).toBeUndefined()
  expect(result.steps.map(step => [step.stepNumber, step.skipReason, (step.result?.data?.output as string | undefined)?.trim()])).toEqual([
    [1, undefined, 'smpl'], [2, 'when', undefined], [3, 'static', undefined], [4, undefined, 'smpl']])
})

it('converts settings, inherited tasks and references to an earlier result', async () => {
  const { config } = (await imported()).project
  expect(config.project.dependencies).toEqual([{ github: 'https://github.com/example/base' }])
  expect(config.project).toMatchObject({ package: { namespace: 'smpl', api_version: '53.0' }, git: { prefix_feature: 'feature/' } })
  expect(config.tasks.assign_permission_sets).toMatchObject({ class_path: 'nimba.AssignPermissionSets', options: { api_names: 'Sales' } })
  expect(config.flows.reuse!.steps[2]!.options).toEqual({ command: '${steps.1.records}' })
  expect(config.flows.greet!.steps[4]).toMatchObject({ ignore_failure: true })
})

it('converts a query without its object, which the query names itself', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
project: { package: { name: Example } }
tasks:
  ask: { class_path: cumulusci.tasks.salesforce.SOQLQuery, options: { object: Account, query: SELECT Id FROM Account, result_file: out.csv } }
`)
  const { project, reason } = await imported()
  expect(project.config.tasks.ask!.options).toEqual({ query: 'SELECT Id FROM Account', result_file: 'out.csv' })
  expect(reason('task', 'ask')).toContain('loses object, because the query itself names the object')
})

it('keeps failed definitions and the steps that use them in place, ready to uncomment', async () => {
  const say = { class_path: 'cumulusci.tasks.command.Command', options: { command: 'echo hi' } }
  const original = {
    project: { source_format: 'sfdx', package: { name: 'App', directory: 'old' } },
    tasks: { first: say, zip: { class_path: 'tasks.zip.Zip', options: { path: 'content', description: 'A\n---\nflows: {}' } }, last: say },
    extra: { items: [1, 2] },
    flows: {
      partial: { steps: { 1: { task: 'first' }, 2: { task: 'zip', options: { path: 'other' } }, 3: { task: 'last' } } },
      broken: { steps: { 1: { task: 'zip' } } },
      final: { steps: { 1: { task: 'last' } } },
    },
  }
  await writeFile(join(directory, 'cumulusci.yml'), yaml.dump(original, { noRefs: true }))
  const { file, incomplete, omissions } = importProject(directory)
  expect(incomplete).toEqual(['partial', 'broken'])
  const text = await readFile(file, 'utf8')
  const zip = omissions.find(item => item.kind === 'task' && item.name === 'zip')!
  expect(text).toContain(`  ## This task was *not* imported into Nimba.\n  ## Reason: ${zip.reason}\n  ## Fix: ${zip.fix}\n  # zip:`)
  expect(text).toMatch(/  first:[^]*\n  # zip:\n  #   class_path: tasks.zip.Zip[^]*\n  last:[^]*\n# extra:[^]*\nflows:/)
  expect(text).toMatch(/  partial:[^]*task: first\n      # '2':\n      #   task: zip[^]*task: last\n  # broken:[^]*\n  final:/)
  const parsed = loadRawYaml(file)
  expect(parsed).not.toHaveProperty('tasks.zip')
  expect(parsed).not.toHaveProperty('flows.broken')
  expect(parsed).not.toHaveProperty('extra')
  expect(parsed).toMatchObject({ flows: { partial: { steps: { 1: { task: 'first' }, 3: { task: 'last' } } } } })
  expect(parsed).not.toHaveProperty('flows.partial.steps.2')
  const restored = yaml.load(text.replace(/^# Imported from cumulusci.yml.\n/, '').replace(/^( *)# /gm, '$1'))
  expect(restored).toMatchObject({ tasks: { zip: original.tasks.zip }, flows: original.flows, extra: original.extra, project: original.project })
})

it('explains each failed task even when the entire tasks section is commented out', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  zip: { class_path: tasks.zip.Zip }
  send: { class_path: tasks.send.Send }
`)
  const { file, omissions } = importProject(directory)
  const text = await readFile(file, 'utf8')
  expect(text).toContain('# tasks:\n')
  expect(text.match(/## Reason:/g)).toHaveLength(2)
  for (const { name, reason, fix } of omissions.filter(item => item.kind === 'task')) {
    expect(text).toContain(`  ## This task was *not* imported into Nimba.\n  ## Reason: ${reason}\n  ## Fix: ${fix}\n  # ${name}:\n  #   class_path:`)
  }
  expect(loadRawYaml(file)).not.toHaveProperty('tasks')
})

it('comments out each use of a failed task and preserves the order after renumbering', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  zip: { class_path: tasks.zip.Zip }
  say: { class_path: cumulusci.tasks.command.Command, options: { command: echo hi } }
flows:
  build:
    steps:
      1: { task: zip }
      1.5: { task: say }
      2: { task: zip, options: { path: assets } }
      3: { task: say, options: { command: ^^zip.path } }
plans:
  install:
    steps:
      1: { task: say }
      2: { task: zip }
orgs:
  scratch:
    dev: { days: 2, other: true, namespaced: true }
`)
  const { file } = importProject(directory)
  const text = await readFile(file, 'utf8')
  expect(text).toContain("      # '1':\n      #   task: zip\n      '2':\n        task: say\n      # '3':\n      #   task: zip")
  expect(text).toContain('      #     command: ^^zip.path')
  expect(text).toContain('      days: 2\n      # other: true\n      namespaced: true')
  const { config } = await Project.load(directory)
  expect(config.flows.build!.steps).toEqual({ 2: { task: 'say' } })
  expect(config.flows.install!.steps).toEqual({ 1: { task: 'say' } })
  expect(config.flows.install!.checks ?? []).toEqual([])
})

it('reports missing steps and runs the steps that converted, including in nested flows', async () => {
  const { project, reason } = await imported()
  expect(reason('task', 'custom')).toContain('Python')
  expect(project.config.tasks).not.toHaveProperty('custom')
  expect(reason('flow', 'broken')).toContain('step 2 (custom)')
  expect(reason('flow', 'odd_condition')).toContain('org_config.is_person_accounts_enabled')
  for (const flow of ['broken', 'outer']) {
    const result = await project.runFlow(flow)
    expect(result.success).toBe(true)
    expect(result.steps.map(step => step.name)).toEqual(flow === 'broken' ? ['say_namespace'] : ['say_namespace', 'broken'])
  }
})

it("keeps Nimba's version of the steps that a project leaves alone in a standard deploy flow", async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
project: { package: { name: Example } }
tasks:
  deploy_mocks: { class_path: cumulusci.tasks.salesforce.Deploy, options: { path: mocks } }
flows:
  deploy_unmanaged: { steps: { 2.1: { task: deploy_mocks } } }
  deploy_packaging: { steps: { 6: { task: None } } }
`)
  const { project: { config: { flows } }, reason } = await imported()
  expect(reason('flow', 'deploy_unmanaged')).not.toContain('incomplete')
  const standard = standardFlows().flows
  const steps = (flow: { steps?: object }) => Object.values(flow.steps!)
  const [unschedule, scratch, kept, uninstall, snapshot] = steps(standard.deploy_unmanaged!)
  expect(steps(flows.deploy_unmanaged!)).toEqual([unschedule, { task: 'deploy_mocks' }, kept, scratch, uninstall, snapshot])
  expect(steps(flows.deploy_packaging!)).toEqual([...steps(standard.deploy_packaging!).slice(0, 2), { task: 'None' }])
})

it("gives a project's own deploy task the project's namespace, as CumulusCI's class does", async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
project: { package: { namespace: smpl } }
tasks:
  deploy_config: { class_path: cumulusci.tasks.salesforce.Deploy, options: { path: config } }
  deploy_other: { class_path: cumulusci.tasks.salesforce.Deploy, options: { path: config, namespace_inject: other } }
`)
  const { tasks } = (await imported()).project.config
  expect(tasks.deploy_config!.options).toEqual({ path: 'config', namespace_inject: '${project.package.namespace}' })
  expect(tasks.deploy_other!.options).toEqual({ path: 'config', namespace_inject: 'other' })
})

it("gives a project's own task the other project settings that its class falls back to", async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  notes: { class_path: cumulusci.tasks.release_notes.task.GithubReleaseNotes, options: { prefix_beta: b/ } }
  merge: { class_path: cumulusci.tasks.github.MergeBranch }
  apex: { class_path: cumulusci.tasks.apex.anon.AnonymousApexTask, options: { apex: x(); } }
  shrink: { class_path: cumulusci.tasks.salesforce.UninstallPackagedIncremental, options: { path: src } }
  slow_tests: { class_path: cumulusci.tasks.apex.testrunner.RunApexTests, options: { test_name_match: Slow% } }
`)
  const { tasks } = (await imported()).project.config
  expect(tasks.notes!.options).toEqual({
    default_branch: '${project.git.default_branch}', prefix_release: '\${project.git.prefix_release}', parsers: '\${project.git.release_notes.parsers}', prefix_beta: 'b/',
  })
  expect(tasks.merge!.options).toEqual({ branch_prefix: '${project.git.prefix_feature}', source_branch: '${project.git.default_branch}' })
  expect(tasks.apex!.options).toEqual({ apex: 'x();', namespace_inject: '${project.package.namespace}' })
  expect(tasks.shrink!.options).toEqual({ path: 'src', package: '${project.package.name}' })
  expect(tasks.slow_tests!.options).toEqual({ namespace: '${project.package.namespace}', test_name_match: 'Slow%', test_name_exclude: '${project.test.name_exclude}', test_suite_names: '${project.test.suite.names}' })
})

it('converts each way to name a source, and the steps that use one', async () => {
  await mkdir(join(directory, 'converted'))
  await writeFile(join(directory, 'converted', 'nimba.yml'), '')
  await writeFile(join(directory, 'cumulusci.yml'), `
sources:
  unpinned: { github: https://github.com/o/a }
  betas: { github: git@github.com:o/b.git, resolution_strategy: include_beta }
  branch: { github: https://github.com/o/c, branch: main }
  built: { github: https://github.com/o/d, resolution_strategy: commit_status }
  server: { github: https://git.example.com/o/e }
  short: { github: https://github.com/o/f, commit: abc123 }
  old: { path: ../old, allow_remote_code: True }
  new: { path: converted }
flows:
  use:
    steps:
      1: { task: 'branch:make', options: { a: $project_config.project__package__name } }
      2: { task: command, options: { command: ^^branch:make.text } }
      3: { flow: 'old:build', when: 'False', options: { deploy: { path: x } } }
  lost: { steps: { 1: { task: 'short:make' } } }
`)
  const { omissions } = importProject(directory)
  const { sources, flows } = loadRawYaml(join(directory, 'nimba.yml')) as { sources: object; flows: Record<string, { steps: object; checks?: { message: string }[] }> }
  const manifest = 'cumulusci.yml'
  expect(sources).toEqual({
    unpinned: { github: 'https://github.com/o/a', release: 'latest', manifest }, betas: { github: 'https://github.com/o/b', release: 'latest_beta', manifest },
    branch: { github: 'https://github.com/o/c', branch: 'main', manifest }, built: { github: 'https://github.com/o/d', release: 'latest', manifest },
    server: { github: 'https://git.example.com/o/e', manifest }, old: { path: '../old', manifest }, new: { path: 'converted' },
  })
  expect(omissions.filter(({ kind }) => kind === 'source').map(({ name }) => name)).toEqual(['built', 'server', 'short', 'old'])
  expect(flows.use!.steps).toEqual({
    1: { task: 'branch:make', options: { a: '${project.package.name}' } },
    2: { task: 'command', options: { command: '${steps.1.text}' } },
    3: { flow: 'old:build', options: { 'old:deploy': { path: 'x' } } },
  })
  expect(omissions.filter(({ kind, name }) => kind === 'flow' && name === 'use').map(({ reason }) => reason)).toEqual([
    expect.stringContaining('gets the settings of this project'), expect.stringContaining('the condition on old:build is gone'), expect.stringContaining('also reach the flows inside old:build'),
  ])
  expect(flows.lost).toBeUndefined()
  expect(omissions.find(item => item.name === 'lost')?.reason).toContain('no source short')
})

it('carries how a project resolves its dependencies, and the version of a source that follows from it', async () => {
  // Two copies of the standard strategies, one of them in CumulusCI's own file.
  expect(overStandard({}).project!.dependency_resolutions).toEqual(standardResolutions)
  await writeFile(join(directory, 'cumulusci.yml'), `
project:
  dependencies:
    - { github: https://github.com/o/a }
    - { project: sfdx-project.json, package_directory: main, password_env_names: { Alpha: KEY } }
  dependency_pins: [{ github: https://github.com/o/a, tag: release/1.0 }]
  dependency_resolutions:
    preproduction: include_beta
    production:
    resolution_strategies:
      unlocked: [latest_release]
      newest: [tag, unmanaged]
sources:
  tools: { github: https://github.com/o/tools, resolution_strategy: preproduction }
  head: { github: https://github.com/o/head, resolution_strategy: newest }
`)
  const { omissions } = importProject(directory)
  const { project, sources } = loadRawYaml(join(directory, 'nimba.yml')) as { project: { dependency_resolutions: unknown }; sources: unknown }
  expect(omissions).toEqual([])
  expect(project).toMatchObject({ dependencies: [{}, { project: 'sfdx-project.json', package_directory: 'main', password_env_names: { Alpha: 'KEY' } }], dependency_pins: [{ tag: 'release/1.0' }] })
  // CumulusCI adds to a standard strategy, where nimba.yml replaces it.
  expect(project.dependency_resolutions).toEqual({ preproduction: 'include_beta', resolution_strategies: {
    unlocked: ['unlocked_exact_branch', 'unlocked_release_branch', 'unlocked_previous_release_branch', 'unlocked_default_branch', 'latest_release'], newest: ['tag', 'unmanaged'] } })
  expect(sources).toEqual({ tools: { github: 'https://github.com/o/tools', release: 'latest_beta', manifest: 'cumulusci.yml' }, head: { github: 'https://github.com/o/head', manifest: 'cumulusci.yml' } })
  await writeFile(join(directory, 'nimba.yml'), 'project: { dependency_pins: [{ github: o/a, tag: x }], dependency_resolutions: { preproduction: include_beta } }')
  const { config } = await Project.load(directory)
  for (const task of ['update_dependencies', 'create_package_version', 'upload_beta', 'meta_xml_dependencies']) {
    expect(resolveReferences(config.tasks[task]!.options, { steps: [], namespaces: { project: config.project } })).toMatchObject({
      dependency_pins: [{ github: 'o/a', tag: 'x' }], dependency_resolutions: { ...standardResolutions, preproduction: 'include_beta' } })
  }
})

it('reports a resolution strategy that Nimba cannot follow', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), 'project: { dependency_resolutions: { production: missing } }')
  const { project, reason } = await imported()
  expect(reason('project', 'dependency_resolutions')).toContain('There is no resolution strategy missing')
  expect(project.config.project).toMatchObject({ dependency_resolutions: standardResolutions })
})

it('carries the folders of the package and of the unpackaged metadata to every task that works on them', async () => {
  const write = (project: string) => writeFile(join(directory, 'cumulusci.yml'), `
project: ${project}
tasks:
  own_pre: { class_path: cumulusci.tasks.salesforce.DeployBundles, options: { path: $project_config.unpackaged_path/pre } }
  own_src: { class_path: cumulusci.tasks.metadata.package.UpdatePackageXml, options: { path: $project_config.mdapi_package_path } }
  own_deploy: { class_path: cumulusci.tasks.salesforce.Deploy, options: { path: $project_config.package_source_path } }
`)
  const paths = async (...names: string[]) => {
    const { config } = (await imported()).project
    await rm(join(directory, 'nimba.yml'))
    const { project } = config
    return names.map(name => resolveReferences(config.tasks[name]!.options, { steps: [], namespaces: { project } }) as { path?: string; revert_path?: string })
      .map(({ path, revert_path }) => revert_path ? [path, revert_path] : path)
  }
  const names = ['deploy', 'deploy_pre', 'uninstall_packaged_incremental', 'update_package_xml', 'create_managed_src', 'own_pre', 'own_src', 'own_deploy']
  await write('{ package: { directory: metadata }, unpackaged_directory: extra }')
  expect(await paths(...names)).toEqual(['metadata', 'extra/pre', 'metadata', 'metadata', ['metadata', 'metadata.orig'], 'extra/pre', 'metadata', 'metadata'])
  await write('{ name: Plain }')
  expect(await paths(...names)).toEqual(['src', 'unpackaged/pre', 'src', 'src', ['src', 'src.orig'], 'unpackaged/pre', 'src', 'src'])
  // Without a path, a task takes the package directory in sfdx-project.json.
  await write('{ source_format: sfdx, package: { directory: built } }')
  expect(await paths(...names)).toEqual([undefined, 'unpackaged/pre', undefined, 'src', ['src', 'src.orig'], 'unpackaged/pre', 'src', undefined])
})

it('runs a command with the environment that the project gives it, and with nothing else when it says so', async () => {
  const print = (name: string) => `"${process.execPath}" -p "[process.env.NIMBA_OUTER, process.env.${name}].join()"`
  await writeFile(join(directory, 'cumulusci.yml'), JSON.stringify({ tasks: {
    added: { class_path: 'cumulusci.tasks.command.Command', options: { command: print('PORT'), env: { PORT: 80 } } },
    alone: { class_path: 'cumulusci.tasks.command.Command', options: { command: print('MODE'), env: '{"MODE": "ci"}', pass_env: false, interactive: false } },
    broken: { class_path: 'cumulusci.tasks.command.Command', options: { command: print('A'), env: 'KEY=hidden' } },
  } }))
  vi.stubEnv('NIMBA_OUTER', 'outer')
  try {
    const { project, omissions } = await imported()
    expect(omissions).toEqual([])
    expect((await project.runTask('added')).data).toMatchObject({ output: 'outer,80' })
    expect((await project.runTask('alone')).data).toMatchObject({ output: ',ci' })
    const { error } = await project.runTask('broken')
    expect(error).toMatchObject({ code: 'INVALID_OPTIONS', message: expect.not.stringContaining('hidden') })
  } finally {
    vi.unstubAllEnvs()
  }
})

it('says why a conversion takes no text for the Salesforce CLI', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  to: { class_path: cumulusci.tasks.sfdx.DxConvertTo, options: { command: project convert mdapi } }
  from: { class_path: cumulusci.tasks.dx_convert_from.DxConvertFrom, options: { src_dir: src, extra: --manifest x.xml } }
`)
  const { reason } = await imported()
  expect(reason('task', 'to')).toContain('nimba.ConvertToSourceFormat does not take command: it is text for the Salesforce CLI')
  expect(reason('task', 'from')).toContain('nimba.ConvertFromSourceFormat does not take extra: it is text for the Salesforce CLI')
})

it('names the commands that replace metadeploy_publish', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), 'flows: { ship: { steps: { 1: { task: metadeploy_publish, options: { tag: x } } } } }')
  expect((await imported()).reason('flow', 'ship')).toContain('nimba publisher publish')
})

it('accounts for each step of the standard deploy flows', () => {
  for (const [name, equivalents] of Object.entries(standardSteps)) {
    expect(Object.keys(equivalents).sort()).toEqual(Object.keys(overStandard({}).flows![name]!.steps!).sort())
    expect(Object.values(equivalents).filter(Boolean).sort()).toEqual(Object.keys(standardFlows().flows[name]!.steps!).sort())
  }
})

it('gives options only to the tasks CumulusCI gives them to, and survives a flow that runs itself', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  say: { class_path: cumulusci.tasks.command.Command, options: { command: echo default } }
flows:
  inner: { steps: { 1: { task: say } } }
  middle: { steps: { 1: { flow: inner } } }
  both: { steps: { 1: { task: say }, 2: { flow: inner } } }
  ignored: { steps: { 1: { flow: middle, when: 'False', options: { say: { command: echo changed } } } } }
  leaking: { steps: { 1: { flow: both, options: { say: { command: echo changed } } } } }
  loop: { steps: { 1: { flow: loop, options: { say: { command: echo changed } } } } }
`)
  const { project, reason } = await imported()
  const result = await project.runFlow('ignored')
  expect(result.steps[0]?.nestedSteps?.[0]?.nestedSteps?.[0]?.result?.data?.output).toMatch(/^default/)
  expect(reason('flow', 'ignored')).toContain('the options for say are gone')
  expect(reason('flow', 'leaking')).toContain('incomplete')
  expect(reason('flow', 'loop')).toContain('would run itself')
})

it('comments out a failed override and the inherited steps that would call the built-in task', async () => {
  const { project } = await imported()
  const text = await readFile(join(directory, 'nimba.yml'), 'utf8')
  expect(text).toContain('  # deploy:\n  #   class_path: tasks.custom.Deploy')
  expect(text).not.toContain('nimba.NotImported')
  expect(text).toContain("      # '2':\n      #   task: deploy")
  expect(project.config.tasks.deploy?.class_path).toBe('nimba.Deploy')
  expect(Object.values(project.config.flows.deploy_unmanaged!.steps).some(step => step.task === 'deploy')).toBe(false)
})

it('leaves cumulusci.yml alone and only replaces nimba.yml on request', async () => {
  await writeFile(join(directory, 'nimba.yml'), 'tasks: {}')
  expect(() => importProject(directory)).toThrow('already exists')
  expect(await readFile(join(directory, 'nimba.yml'), 'utf8')).toBe('tasks: {}')
  importProject(directory, { overwrite: true })
  expect(await readFile(join(directory, 'nimba.yml'), 'utf8')).toContain('# Imported from cumulusci.yml.')
  expect(await readFile(join(directory, 'cumulusci.yml'))).toEqual(await readFile(fixture))
})

it('keeps the existing nimba.yml if the replacement cannot be converted', async () => {
  await writeFile(join(directory, 'nimba.yml'), 'tasks: {}')
  await writeFile(join(directory, 'cumulusci.yml'), 'tasks: [')
  expect(() => importProject(directory, { overwrite: true })).toThrow()
  expect(await readFile(join(directory, 'nimba.yml'), 'utf8')).toBe('tasks: {}')
})

it('writes the scratch orgs', async () => {
  const { omissions } = importProject(directory)
  expect(loadRawYaml(join(directory, 'nimba.yml'))).toMatchObject({ orgs: { scratch: { dev_plus: { config_file: 'orgs/dev.json' } } } })
  expect(omissions.filter(({ kind }) => kind === 'org')).toEqual([])
})

it('carries every setting of a scratch org', async () => {
  const dev = { config_file: 'orgs/dev.json', days: 3, namespaced: true, setup_flow: 'dev_org', noancestors: true, release: 'preview' }
  await writeFile(join(directory, 'cumulusci.yml'), JSON.stringify({ orgs: { scratch: { dev } } }))
  expect(importProject(directory).omissions).toEqual([])
  expect(loadRawYaml(join(directory, 'nimba.yml'))).toMatchObject({ orgs: { scratch: { dev } } })
})

it("merges a project over the standard flows by CumulusCI's rules", () => {
  const { flows, tasks } = overStandard({
    tasks: { deploy: { description: 'Ours', options: null } },
    flows: {
      config_dev: { steps: { 1: { task: 'None' }, 2: { flow: 'config_qa' }, 3: { task: 'deploy' }, 90: { options: { a: 1 } } } },
      dev_org: { steps: { 1: { options: { update_dependencies: { security_type: 'PUSH' } } }, 3: { flow: 'None', task: 'deploy' } } },
    },
  })
  expect(flows!.config_dev!.steps).toEqual({
    1: { task: 'None' }, 2: { flow: 'config_qa' }, 3: { task: 'deploy' }, 90: { task: 'load_sample_data', options: { a: 1 } } })
  expect(flows!.dev_org!.steps![1]).toEqual({
    flow: 'dependencies', options: { update_dependencies: { resolution_strategy: 'preproduction', security_type: 'PUSH' } } })
  expect(flows!.dev_org!.steps![3]).toEqual({ task: 'deploy' })
  expect(tasks!.deploy).toMatchObject({ description: 'Ours', options: { default_path: '$project_config.package_source_path' } })
})

it("keeps a project's own release note sections, and reports a parser written in Python", async () => {
  const notes = (class_path: string) => writeFile(join(directory, 'cumulusci.yml'), `project: { git: { release_notes: { parsers: { 7: { class_path: ${class_path}, title: Ours } } } } }`)
  await notes('cumulusci.tasks.release_notes.parser.GithubLinesParser')
  const kept = await imported()
  expect(kept.omissions).toEqual([])
  expect(kept.project.config.project).toMatchObject({ git: { release_notes: { parsers: { 7: { title: 'Ours', kind: 'lines' } } } } })
  await rm(join(directory, 'nimba.yml'))
  await notes('tasks.notes.Mine')
  const { project, reason } = await imported()
  expect(reason('project', 'git.release_notes')).toContain('tasks.notes.Mine')
  expect(project.config.project).not.toHaveProperty('git.release_notes.parsers.7')
})

it('leaves out an option that CumulusCI ignores, and stops at one that only Nimba lacks', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  tests: { class_path: cumulusci.tasks.apex.testrunner.RunApexTests, options: { typo: 1, test_name_match: '%_TEST' } }
  install: { class_path: cumulusci.tasks.salesforce.InstallPackageVersion, options: { activate_remote_site_settings: true, activateRSS: false, version: 04t000000000001AAA, interactive: true } }
  sourcery: { class_path: cumulusci.tasks.robotframework.Robot, options: { suites: tests, stdout: log.txt } }
flows:
  trial: { steps: { 1: { task: update_admin_profile, options: { namespaced: true } } } }
  nested: { steps: { 1: { flow: trial, options: { update_admin_profile: { namespaced: true } } } } }
  robots: { steps: { 1: { task: robot, options: { stdout: log.txt, typo: 1 } } } }
`)
  const { project: { config }, reason } = await imported()
  expect(config.tasks.tests).toMatchObject({ options: { test_name_match: '%_TEST' } })
  expect(config.tasks.tests!.options).not.toHaveProperty('typo')
  expect(reason('task', 'tests')).toContain('loses typo, because CumulusCI does not know')
  expect(config.tasks.install!.options).toMatchObject({ activate_remote_site_settings: false })
  expect(config.tasks.install!.options).not.toHaveProperty('interactive')
  expect(reason('task', 'install')).toContain('loses interactive, because Nimba asks')
  expect(reason('task', 'sourcery')).toBe('nimba.Robot has no option stdout')
  expect(config.flows.trial).toEqual({ steps: { 1: { task: 'update_admin_profile', options: {} } } })
  expect(reason('flow', 'trial')).toContain('update_admin_profile loses namespaced')
  expect(reason('flow', 'nested')).toContain('for update_admin_profile, loses namespaced')
  expect(reason('flow', 'robots')).toBe('incomplete: step 1 (robot): nimba.Robot has no option stdout')
})

it('gives an option the type that the task wants, as CumulusCI does when it reads one', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  tests: { class_path: cumulusci.tasks.apex.testrunner.RunApexTests, options: { managed: 'no', required_per_class_code_coverage_percent: '95' } }
  base: { class_path: cumulusci.tasks.salesforce.InstallPackageVersion, options: { namespace: base, version: 1.0, security_type: none } }
`)
  const { config: { tasks } } = (await imported()).project
  expect(tasks.tests!.options).toMatchObject({ managed: false, required_per_class_code_coverage_percent: 95 })
  expect(tasks.base!.options).toMatchObject({ version: '1.0', security_type: 'NONE' })
})

it('does not load a source again from inside itself', () => {
  const file = join(directory, 'cumulusci.yml')
  writeFileSync(file, `
sources: { released: { github: https://github.com/o/a, release: latest }, other: { github: https://github.com/o/a, tag: v1 } }
flows:
  upgrade: { steps: { 1: { flow: released:dependencies }, 2: { flow: other:dependencies } } }
`)
  const read = (pin: string) => readManifest({}, { manifestPath: file, root: directory, origin: { kind: 'git', url: 'https://github.com/o/a.git', pin } }) as { sources: object; flows: Record<string, { checks?: object[] }> }
  const { sources, flows } = read('release latest')
  expect(Object.keys(sources)).toEqual(['other'])
  expect(flows.upgrade!.checks).toMatchObject([{ message: expect.stringContaining('no source released') }])
  expect(Object.keys(read('branch main').sources)).toEqual(['released', 'other'])
})

it('names a flow of the project as the cause when a standard flow runs it', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks: { ours: { class_path: tasks.ours.Ours } }
flows:
  config_managed: { steps: { 9: { task: ours } } }
  mine: { steps: { 1: { flow: install_prod } } }
`)
  const { project, reason } = await imported()
  expect(reason('flow', 'mine')).toContain('step 1 (install_prod): it is an incomplete flow')
  expect(project.config.flows.mine!.steps[1]).toMatchObject({ flow: 'install_prod' })
  expect(project.config.flows.mine!.checks ?? []).toEqual([])
})

it('names a real Nimba task in every row, and accounts for every standard flow', () => {
  expect(Object.values(classes).filter(({ task }) => !Object.hasOwn(builtInTasks, task))).toEqual([])
  const { flows, waiting } = standardFlows()
  // A step of a project can run any of them.
  expect(waiting).toEqual({})
  expect(Object.keys(flows)).toEqual(expect.arrayContaining(['dev_org', 'qa_org', 'dependencies', 'ci_master', 'deploy_unmanaged_ee', 'unmanaged_ee', 'uninstall_managed']))
  expect(new Set([...Object.keys(flows), ...Object.keys(waiting)])).toEqual(new Set(Object.keys(overStandard({}).flows!)))
})

it('turns a MetaDeploy plan into a flow with its checks and what a customer sees', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  own: { class_path: tasks.own.Check }
flows:
  install: { steps: { 1: { task: log } } }
plans:
  install:
    title: Install it
    slug: install
    checks:
      - { when: 'not tasks.check_chatter_enabled()', action: error, message: Turn on Chatter. }
    steps:
      1: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { name: Give access, is_required: False } }
      2: { task: execute_anon, options: { apex: 'A.b();' }, ui_options: { is_recommended: False, is_required: False }, checks: [{ when: "'X' in tasks.get_available_licenses()", action: skip }] }
      3: { flow: install, ui_options: { log: { name: Say it } } }
  unsafe:
    preflight_message: Hello
    checks: [{ when: not tasks.own(), action: error, message: No. }, { when: tasks.query(query='SELECT Id FROM User'), action: warn, message: No. }]
    steps: { 1: { task: execute_anon, options: { apex: 'A.b();' } } }
`)
  const { project: { config: { flows } }, reason } = await imported()
  expect(flows.install_plan).toMatchObject({
    description: 'Install it', checks: [{ when: 'not tasks.check_chatter_enabled()', action: 'error', message: 'Turn on Chatter.' }],
    steps: {
      1: { ui_options: { name: 'Give access', status: 'recommended' } },
      2: { ui_options: { name: 'execute_anon', status: 'optional' }, checks: [{ when: "'X' in tasks.get_available_licenses()", action: 'skip' }] },
      3: { flow: 'install', ui_options: { log: { name: 'Say it' } } },
    },
  })
  expect(reason('plan', 'install')).toBe('')
  // The install would go ahead without a check that is missing, so the flow stops.
  expect(flows.unsafe!.checks).toMatchObject([{ when: true, action: 'error' }])
  expect(flows.unsafe!.checks![0]!.message).toMatch(/not tasks\.own\(\).*Python.*query gives no answer/)
})

it('converts what a plan says about itself and about the steps inside its flows, for a release that needs no edits', async () => {
  for (const bundle of ['first', 'second']) {
    await mkdir(join(directory, 'unpackaged', 'post', bundle), { recursive: true })
    await writeFile(join(directory, 'unpackaged', 'post', bundle, 'package.xml'), '<Package/>')
  }
  const kept = 'not org_config.scratch'
  await writeFile(join(directory, 'cumulusci.yml'), `
project: { package: { name: Example, namespace: smpl } }
tasks:
  prepare: { class_path: cumulusci.tasks.apex.anon.AnonymousApexTask, name: Prepare the org, options: { apex: 'A.b();' }, ui_options: { kind: onetime }, checks: [{ when: "${kept}", action: warn, message: Slow. }] }
flows:
  outer: { steps: { 1: { flow: inner }, 2: { task: assign_permission_sets, options: { api_names: Sales } }, 3: { task: deploy_post } } }
  inner: { steps: { 1: { task: prepare, ui_options: { description: Runs once. } } } }
plans:
  install:
    title: Install Example
    slug: Get_it
    tier: secondary
    is_listed: False
    allowed_org_providers: [user, devhub]
    preflight_message: Before.
    preflight_message_additional: Read this.
    post_install_message: After.
    error_message: Sorry.
    visible_to: Partners
    checks: [{ when: "${kept}", action: hide }]
    steps:
      1: { task: install_managed, options: { version: '1.2' } }
      2: { flow: outer, ui_options: { assign_permission_sets: { name: Give access, is_required: False, is_recommended: False }, deploy_post: { first: { name: Reports } } } }
      3: { task: prepare, ui_options: { name: Again }, checks: [{ when: "${kept}", action: optional }] }
`)
  const { project, reason } = await imported()
  expect(reason('plan', 'install')).toBe('it loses visible_to, which a Nimba release does not have')
  const { plan, steps, checks } = await project.publish('install', '1.2', join(directory, 'release'))
  expect(plan).toEqual({
    title: 'Install Example', slug: 'Get_it', tier: 'secondary', is_listed: false, allowed_org_providers: ['user', 'devhub'],
    preflight_message: 'Before.\n\nRead this.', post_install_message: 'After.', error_message: 'Sorry.',
  })
  expect(steps.map(({ path, ui_options }) => [path, ui_options])).toEqual([
    ['1', { name: 'Install Example 1.2', status: 'required', kind: 'managed' }],
    ['2/1/1', { name: 'Prepare the org', description: 'Runs once.', status: 'required', kind: 'onetime' }],
    ['2/2', { name: 'Give access', status: 'optional', kind: 'other' }],
    ['2/3/1', { name: 'Reports', status: 'required', kind: 'metadata' }],
    ['2/3/2', { name: 'Deploy unpackaged/post/second', status: 'required', kind: 'metadata' }],
    ['3', { name: 'Again', status: 'required', kind: 'onetime' }],
  ])
  expect(checks.map(({ path, action }) => [path, action])).toEqual([['', 'hide'], ['2/1/1', 'warn'], ['3', 'warn'], ['3', 'optional']])
})

it('keeps the checks on the steps of a flow for the plans that use it, and an ordinary run ignores them', async () => {
  const check = (when: string, action: string) => `checks: [{ when: "${when}", action: ${action}, message: Stop. }]`
  await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  own: { class_path: tasks.own.Check }
  prepare: { class_path: cumulusci.tasks.apex.anon.AnonymousApexTask, options: { apex: 'A.b();' } }
  install_managed: { ${check('org_config.scratch', 'warn')} }
flows:
  customer: { steps: { 1: { task: prepare }, 2: { task: prepare, ${check('not org_config.scratch', 'hide')} } } }
  ordinary: { steps: { 1: { task: log, options: { line: Hello }, ${check('True', 'error')} } } }
  unknown: { steps: { 1: { task: log, options: { line: Hello }, ${check('not tasks.own()', 'skip')} } } }
plans:
  install: { slug: install, steps: { 1: { flow: customer } } }
  standard: { slug: standard, steps: { 1: { flow: install_prod } } }
  unsafe: { slug: unsafe, steps: { 1: { flow: unknown } } }
`)
  const { project, reason } = await imported()
  expect(reason('flow', 'customer') + reason('flow', 'ordinary') + reason('plan', 'install')).toBe('')
  // A standard flow is Nimba's own, so the check stands on the plan's step.
  expect(project.config.flows.standard!.steps[1]!.checks).toMatchObject([{ when: 'org_config.scratch', action: 'warn' }])
  const { checks } = await project.publish('install', '1.0', join(directory, 'release'))
  expect(checks).toEqual([{ path: '1/2', when: 'not org_config.scratch', action: 'hide', message: 'Stop.' }])

  for (const flow of ['ordinary', 'unknown']) {
    const { error, steps } = await project.runFlow(flow)
    expect([error, steps.map(step => step.skipReason)]).toEqual([undefined, [undefined]])
  }
  expect(reason('flow', 'unknown')).toMatch(/step 1 loses the check "not tasks\.own\(\)".*Python.*no release can hold it/)
  expect(reason('plan', 'unsafe')).toMatch(/^incomplete: step 1 the check "not tasks\.own\(\)"/)
  // Another plan that uses the flow later, or one of a project that has this one as a source, cannot leave the check out either.
  await expect(project.publish('unknown', '1.0', join(directory, 'other'))).rejects.toThrow(/always fails: The import left out the check "not tasks\.own\(\)"/)
})

it('converts the services of a project, and says what needs Python or another name', async () => {
  await writeFile(join(directory, 'cumulusci.yml'), `
services:
  billing:
    description: The billing API
    class_path: tasks.billing.Config
    validator: tasks.billing.validate
    attributes:
      key: { description: The key, required: True, sensitive: True }
      port: { default: 443, default_factory: tasks.billing.port }
  github: { attributes: { token: { required: True } } }
`)
  const { project, reason } = await imported()
  expect(project.config.services).toEqual({ billing: {
    description: 'The billing API',
    attributes: { key: { description: 'The key', required: true, sensitive: true }, port: { default: '443', required: false, sensitive: false } },
  } })
  expect(reason('service', 'billing')).toBe('it loses class_path, validator, port.default_factory, because Nimba runs no Python for a login')
  expect(reason('service', 'github')).toBe('Nimba already has a service with this name')
  expect(reason('section', 'services')).toBe('')
})
