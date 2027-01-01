import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'nimba install '))
const folder = join(home, 'consumer')
const node = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, encoding: 'utf8' }).trim()
const npm = process.env.npm_execpath
try {
  mkdirSync(folder)
  const tarball = process.argv[2]
  const name = tarball ? '@nimba/dev' : 'nimba'
  const file = tarball ? resolve(tarball) : './' + JSON.parse(node(process.cwd(), npm, 'pack', '--json', '--pack-destination', folder))[0].filename
  writeFileSync(join(folder, 'package.json'), '{"private":true}')
  node(folder, npm, 'install', '--no-audit', '--no-fund', file)
  node(folder, '--input-type=module', '-e', `
    import { Project } from '${name}'
    import { provideNimba } from './node_modules/${name}/dist/task-files.js'
    import assert from 'node:assert/strict'
    provideNimba()
    for (const id of ['nimba', '@nimba/dev']) assert.equal((await import(id)).Project, Project)
  `)
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
    PATH: join(folder, 'node_modules', '.bin') + delimiter + process.env.PATH,
    HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, CODEX_HOME: join(home, '.codex') }
  const fresh = join(folder, 'FirstProject')
  mkdirSync(fresh)
  const cli = (...args) => execFileSync(process.execPath, [join(folder, 'node_modules', name, 'dist/cli/index.js'), ...args],
    { cwd: fresh, env, encoding: 'utf8', windowsHide: true })
  try {
    cli('init', '--yes', '--clients', 'codex', '--guidance')
    cli('init', '--yes', '--clients', 'claude', '--access', 'owner')
    const report = JSON.parse(cli('doctor', '--mcp', '--json'))
    assert.equal(report.ok, true)
    for (const mode of ['plan', 'owner'])
      assert.ok(report.checks.some(check => check.name === 'MCP · ' + mode && check.state === 'ok'))
    cli('init', '--yes', '--remove')
  } finally { cli('daemon', 'stop') }
  const workspace = join(folder, 'plugin project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'nimba.yml'), 'tasks: {}')
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { listPlugins, managePlugins, pluginView, Project, settings, changeSettings } from '${name}'
    const root = process.cwd()
    const { project: revision } = settings(root)
    changeSettings(root, 'project', revision, { scripts: 'deny' }, false)
    await managePlugins(root, 'install', process.argv[1], async info => info.name === 'org-inspector')
    assert.equal((await listPlugins(root))[0].status, 'ready')
    assert.match(await pluginView(root, 'org-inspector'), /index\\.html$/)
    const project = await Project.load()
    try {
      assert.equal((await project.runTask('inspector_help')).success, true)
      const blocked = await project.runTask('command', { command: 'echo should-not-run' })
      assert.equal(blocked.success, false)
      assert.match(blocked.error.message, /scripts denied/)
    } finally {
      await (await project.daemon()).shutdown()
    }
    await managePlugins(root, 'uninstall', 'org-inspector', async () => false)
    assert.deepEqual(await listPlugins(root), [])
  `, join(process.cwd(), 'examples', 'plugins', 'org-inspector')], { cwd: workspace, env, windowsHide: true })
  const run = command => execSync(join('node_modules', '.bin', command), { cwd: folder, env, encoding: 'utf8' }).trim()
  const installed = join(folder, 'node_modules', name)
  const { version, license } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  assert.equal(license, 'MIT')
  assert.equal(readFileSync(join(installed, 'LICENSE'), 'utf8'), readFileSync('LICENSE', 'utf8'))
  if (tarball) assert.equal(basename(tarball), 'nimba-dev-' + version + '.tgz')
  else assert.equal(version, JSON.parse(readFileSync('package.json', 'utf8')).version)
  assert.equal(run('nimba --version'), version)
  assert.match(run('nimba-publisher --help'), /test-releases/)
  writeFileSync(join(folder, 'nimba.yml'), 'project: { name: Example, package: { name: Example } }\ntasks: { hello: { class_path: nimba.LogLine, options: { line: hello } } }')
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { Project, connectDaemon } from '${name}'
    import { writeFileSync } from 'node:fs'
    import { resolve } from 'node:path'
    const project = await Project.load()
    let id
    const result = await project.runTask('util_sleep', { seconds: 1 }, { onStart(value) { id = value } })
    const daemon = await project.daemon()
    try {
      assert.equal((await (await connectDaemon()).authority({ kind: 'whoami' })).mode, 'owner')
      assert.equal(result.success, true)
      assert.ok(id)
      assert.equal((await daemon.get(id)).state, 'succeeded')
      const events = []
      for await (const event of daemon.stream(id)) events.push(event.seq)
      assert.ok(events.length)
      assert.deepEqual(await project.writes(id), [])
      const runner = await project.runner()
      const calls = []
      const failed = await runner.runTask('command', { command: 'exit 2' }, {
        retries: 1, retryDelay: attempt => attempt,
        retryWhen: async (_, attempt) => { calls.push(attempt); return true },
        beforeRetry: (_, attempt, delay) => { calls.push([attempt, delay]) },
      })
      assert.equal(failed.success, false)
      assert.deepEqual(calls, [1, [1, 1]])
      const user = await daemon.authority({ kind: 'issue', mode: 'execute', maxRuns: 1, ttlMs: 60000 })
      process.env.NIMBA_SESSION_FILE = resolve('../worker.token')
      writeFileSync(process.env.NIMBA_SESSION_FILE, user.token, { mode: 0o600, flag: 'wx' })
      const worker = await connectDaemon()
      const task = { kind: 'task', name: 'hello' }
      await assert.rejects(worker.start(task), /approval pending/)
      const [request] = await daemon.authority({ kind: 'pending' })
      await daemon.authority({ kind: 'decide', id: request.id, decision: 'once' })
      const job = await worker.start(task)
      const history = []
      for await (const event of worker.stream(job.id)) history.push(event.type)
      assert.ok(history.includes('worker_started'))
      assert.equal((await worker.get(job.id)).state, 'succeeded')
      await assert.rejects(worker.start(task), /limit reached/)
    } finally { await daemon.shutdown() }
  `], { cwd: folder, env, windowsHide: true, timeout: 90000 })
  assert.match(run('nimba flow info release_unlocked_beta'), /create_package_version/)
  assert.match(run('nimba flow info release_unlocked_production'), /promote_package_version/)
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
}
