import { execFile } from 'node:child_process'
import { mkdir, mkdtemp,readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

/** Runs the built command, so build first. */
const nimba = async (cwd: string, ...args: string[]) =>
  (await promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd })).stdout.trim()

it('tells its own version apart from the version of a release', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-cli-'))
  try {
    await writeFile(join(directory, 'nimba.yml'), "flows: { setup: { steps: { 1: { task: execute_anon, options: { apex: 'A.b();' } } } } }")
    expect(await nimba(directory, '--version')).toBe((JSON.parse(await readFile('package.json', 'utf8')) as { version: string }).version)
    await nimba(directory, 'publisher', 'publish', 'setup', '--version', '3.1.4', '--out', 'release')
    expect(JSON.parse(await readFile(join(directory, 'release', 'release.json'), 'utf8'))).toMatchObject({ version: '3.1.4' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/** Runs `work` in an empty project folder, with a home folder of its own. */
async function inFolder(work: (directory: string, run: (...args: string[]) => Promise<string>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'nimba-cli-'))
  const directory = join(root, 'my-project')
  await mkdir(directory)
  const env = { ...process.env, HOME: root, USERPROFILE: root }
  try {
    await work(directory, async (...args) => (await promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd: directory, env })).stdout.trim())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function nestedRun(directory: string) {
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, NO_COLOR: '1' }
  await writeFile(join(directory, 'nimba.yml'), JSON.stringify({
    tasks: { greet: { class_path: 'nimba.Shell', description: 'Print a greeting.', options: { command: 'echo hello', env: { KEY: 'private-value' } } } },
    flows: {
      demo: { steps: { 1: { flow: 'inner' } } },
      inner: { steps: {
        1: { task: 'greet' },
        2: { task: 'deploy', when: false },
        3: { task: 'command', options: { command: 'exit 2' }, retries: 1, retryDelay: 1, ignore_failure: true },
      } },
    },
  }))
  return (...args: string[]) => promisify(execFile)(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd: directory, env })
}

it('shows paths, classes, skipped conditions and retries in debug mode', () => inFolder(async directory => {
  const run = await nestedRun(directory)
  const { stdout, stderr } = await run('flow', 'run', 'demo', '--debug')
  expect(stdout).toBe('')
  expect(stderr).toMatch(/1\/1 +greet.*nimba\.Shell/)
  expect(stderr).toMatch(/Print a greeting\.[\s\S]*hello/)
  expect(stderr).toMatch(/1\/2\s+deploy.*skipped[\s\S]*Condition was false/)
  expect(stderr.match(/Retrying command/g)).toHaveLength(1)
  expect(stderr).toMatch(/1\/3\s+command.*ignored failure/)
  expect(stderr).toContain('1 done · 1 skipped · 1 ignored')
  expect(stderr).not.toMatch(/private-value|Executing step|\x1b/)
  const saved = await readFile(join(directory, '.nimba', 'logs', 'last-run.json'), 'utf8')
  expect(saved).toMatch(/1\/1\s+greet/)
  expect(saved).not.toContain('private-value')
}), 60_000)

it('keeps redirected progress readable and task results on stdout', () => inFolder(async directory => {
  const run = await nestedRun(directory)
  const { stdout, stderr } = await run('flow', 'run', 'demo')
  expect(stdout).toBe('')
  expect(stderr).toMatch(/inner[\s\S]*hello[\s\S]*✓ greet/)
  expect(stderr.match(/greet/g)).toHaveLength(1)
  expect(stderr).not.toMatch(/nimba\.Shell|1\/[123]\b|[│|]|\x1b|private-value/)
  const task = await run('task', 'run', 'greet')
  expect(task.stderr.match(/\bgreet\b/g)).toHaveLength(1)
  expect(task.stderr).toContain('✓ Completed')
  expect(JSON.parse(task.stdout)).toMatchObject({ output: 'hello' })
}), 60_000)

it('keeps top-level progress, warnings and ignored failures in quiet mode', () => inFolder(async directory => {
  const run = await nestedRun(directory)
  const { stdout, stderr } = await run('flow', 'run', 'demo', '--quiet')
  expect(stdout).toBe('')
  expect(stderr).toContain('inner')
  expect(stderr).not.toMatch(/greet|hello|deploy|Condition was false/)
  expect(stderr).toContain('Retrying command')
  expect(stderr).toMatch(/command.*ignored failure/)
}), 60_000)

it('streams one JSON object per line for nested runs and ends a task with its data', () => inFolder(async directory => {
  const run = await nestedRun(directory)
  const events = (out: string) => out.trim().split(/\r?\n/).map(line => JSON.parse(line))
  const flow = await run('flow', 'run', 'demo', '--json')
  const rows = events(flow.stdout)
  expect(rows[0]).toMatchObject({ event: 'run.start' })
  expect(rows).toContainEqual(expect.objectContaining({ event: 'step.start', path: '1/1' }))
  expect(rows).toContainEqual(expect.objectContaining({ event: 'message', message: 'hello', path: '1/1' }))
  expect(rows).toContainEqual(expect.objectContaining({ event: 'step.end', path: '1/1', status: 'done' }))
  expect(rows).toContainEqual(expect.objectContaining({ event: 'step.end', path: '1/2', status: 'skipped' }))
  expect(rows).toContainEqual(expect.objectContaining({ event: 'step.end', path: '1/3', status: 'ignored' }))
  expect(rows.at(-1)).toMatchObject({ event: 'run.end', success: true, counts: { done: 1, skipped: 1, ignored: 1, failed: 0 } })
  expect(flow.stdout).not.toContain('private-value')
  const task = await run('task', 'run', 'greet', '--json')
  expect(events(task.stdout).at(-1)).toMatchObject({ event: 'run.end', success: true, data: { output: 'hello' } })
}), 60_000)

it('starts a project without a terminal, which every command can then load', () => inFolder(async (directory, run) => {
  await writeFile(join(directory, 'README.md'), 'mine')
  await run('project', 'init', '--package-name', 'My Package', '--extend', 'NPSP', '--code-coverage', '80')
  expect(await readFile(join(directory, 'README.md'), 'utf8')).toBe('mine')
  const settings = await run('project', 'info')
  expect(settings).toMatch(/^name: my-project$/m)
  expect(settings).toContain('- github: https://github.com/SalesforceFoundation/NPSP')
  expect((JSON.parse(await run('org', 'list', '--json')) as { name: string }[]).map(({ name }) => name)).toEqual(['beta', 'dev', 'feature', 'qa', 'release'])
  expect(JSON.parse(await run('task', 'info', 'run_tests', '--json'))).toMatchObject({ options: { required_org_code_coverage_percent: 80 } })
  await expect(run('project', 'init')).rejects.toThrow('already has a nimba.yml')
}), 60_000)

it('reports a CumulusCI import as JSON and can repeat the report without changing nimba.yml', () => inFolder(async (directory, run) => {
  await writeFile(join(directory, 'cumulusci.yml'), 'tasks: { zip: { class_path: tasks.zip.Zip }, run_tests: { options: { required_org_code_coverage_percent: 75 } } }')
  const file = join(directory, 'nimba.yml')
  const report = JSON.parse(await run('import', '--json'))
  expect(report).toMatchObject({ file, written: true, tasks: ['run_tests'], flows: [], incomplete: [],
    omissions: [{ kind: 'task', name: 'zip', reason: expect.stringContaining('Python'), fix: expect.any(String) }] })
  expect(await readFile(file, 'utf8')).toContain('  # zip:\n  #   class_path: tasks.zip.Zip')
  await writeFile(file, 'tasks: {}')
  expect(JSON.parse(await run('import', '--dry-run', '--json'))).toEqual({ ...report, written: false })
  expect(await readFile(file, 'utf8')).toBe('tasks: {}')
}), 60_000)

it('requires explicit permission to replace nimba.yml and honors dry runs even with --force', () => inFolder(async (directory, run) => {
  const file = join(directory, 'nimba.yml')
  await writeFile(join(directory, 'cumulusci.yml'), 'project: { name: Example }')
  await writeFile(file, 'tasks: {}')
  await expect(run('import', '--json')).rejects.toThrow('--overwrite')
  expect(JSON.parse(await run('import', '--force', '--dry-run', '--json')).written).toBe(false)
  expect(await readFile(file, 'utf8')).toBe('tasks: {}')
  for (const flag of ['--overwrite', '--force']) {
    await writeFile(file, 'tasks: {}')
    expect(JSON.parse(await run('import', flag, '--json')).written).toBe(true)
    expect(await readFile(file, 'utf8')).toContain('name: Example')
  }
}), 60_000)

it('writes nimba.yml for a Salesforce DX project', () => inFolder(async (directory, run) => {
  await writeFile(join(directory, 'sfdx-project.json'), JSON.stringify({
    packageDirectories: [{ path: 'lib' }, { path: 'app', package: 'Sales', default: true, dependencies: [{ package: 'Base' }] }], namespace: 'acme', sourceApiVersion: '66.0',
  }))
  await run('project', 'import')
  expect(await run('project', 'info')).toMatch(/name: my-project\n(.|\n)*name: Sales\n(.|\n)*namespace: acme\n(.|\n)*api_version: '66.0'\n(.|\n)*- project: sfdx-project.json/)
}), 60_000)

it('keeps the error of the last command, without the secrets that it had', () => inFolder(async (directory, run) => {
  await writeFile(join(directory, 'nimba.yml'), "tasks: { broken: { class_path: broken } }\nflows: {}")
  await writeFile(join(directory, 'package.json'), '{ "type": "module" }')
  await writeFile(join(directory, 'broken.ts'), `import { BaseTask } from '@db-lyon/flowkit'
    export default class Broken extends BaseTask {
      get taskName() { return 'broken' }
      async execute() { throw new Error('refused ' + this.options.api_key) }
    }`)
  await expect(run('task', 'run', 'broken', '-o', 'api_key=hunter2hunter2')).rejects.toThrow('refused')
  const shown = await run('error', 'info')
  expect(shown).toContain('nimba task run broken -o api_key=[hidden]')
  expect(shown).toMatch(/refused \[hidden\]\n +at /)
  expect(await run('error', 'info')).toBe(shown)
  const preview = await run('error', 'gist')
  expect(preview).toMatch(/nimba task\n.*\nError recorded/)
  expect(preview).not.toMatch(/broken|hunter|api_key|refused|\.ts/)
  expect(preview).toMatch(/--publish [a-f0-9]{64}$/)
  await expect(run('error', 'gist', '--publish', 'stale')).rejects.toThrow('review the current summary')
}), 60_000)

it('describes only what a project adds', () => inFolder(async (directory, run) => {
  await writeFile(join(directory, 'nimba.yml'), "tasks: { hello: { class_path: nimba.Shell, options: { command: echo hi } } }\nflows: { greet: { steps: { 1: { task: hello } } } }")
  expect((await run('task', 'doc', '--project')).match(/^## .+$/gm)).toEqual(['## hello'])
  expect(await run('flow', 'doc', '--project')).toMatch(/^# Flows\n\n## greet\n(.|\n)*- 1: task `hello`$/)
}), 60_000)

it('finds in plain Node every name it loads from a Salesforce library, which the test runner does not show', async () => {
  const names = new Set<string>()
  for (const file of await readdir('src', { recursive: true })) {
    if (!file.endsWith('.ts')) continue
    const code = await readFile(join('src', file), 'utf8')
    for (const [, found, library] of code.matchAll(/const \{([^}]+)\} = await import\('(@salesforce\/[^']+)'\)/g)) {
      for (const name of found!.split(',')) names.add(`${library} ${name.split(':')[0]!.trim()}`)
    }
  }
  expect(names.size).toBeGreaterThan(5)
  const script = `for (const pair of ${JSON.stringify([...names])}) { const [library, name] = pair.split(' '); if ((await import(library))[name] === undefined) console.log(pair) }`
  expect((await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script])).stdout).toBe('')
}, 30_000)
