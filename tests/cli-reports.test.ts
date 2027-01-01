import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, expect, it, vi } from 'vitest'
import { importCommands } from '../src/cli/import.js'
import { flowCommands } from '../src/cli/flow.js'
import { taskCommands } from '../src/cli/task.js'
import { Project } from '../src/project.js'
import { publisherCommands } from '../src/cli/publisher.js'
import { recoverCommand } from '../src/cli/recover.js'
import { Org } from '../src/salesforce/org.js'
import { answerSteps, publishRelease } from './hosted/release.js'
import { localOrg } from './server.js'

// These unit tests replace Salesforce transports in-process. The CLI integration tests use the real daemon.
vi.mock('../src/daemon/sdk.js', async () => ({ ...await import('../src/project.js'), ...await import('../src/releases.js') }))

vi.mock('../src/daemon/client.js', () => ({
  invoke: async (_root: string, { file, flags }: { file: string; flags: object }, { signal }: { signal: AbortSignal }) =>
    (await import('../src/recovery/command.js')).recoverReport(file, flags, signal),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function run(...args: string[]) {
  const cli = new Command()
  for (const add of [importCommands, publisherCommands, recoverCommand, flowCommands, taskCommands]) add(cli)
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  vi.stubEnv('NO_COLOR', '1')
  try {
    await cli.parseAsync(args, { from: 'user' })
    return { out: stdout.mock.calls.map(([s]) => s).join(''), err: stderr.mock.calls.map(([s]) => s).join('') }
  } finally {
    stdout.mockRestore()
    stderr.mockRestore()
  }
}

it('shows triggered flow checks and task options while keeping JSON free of presentation', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'nimba-inspect-'))
  try {
    await writeFile(join(folder, 'nimba.yml'), JSON.stringify({
      flows: { demo: { description: 'Test the project.', steps: {
        1: { task: 'run_tests', checks: [{ when: true, action: 'error', message: 'Missing metadata.' }] },
      } } },
    }))
    vi.spyOn(Project, 'load').mockResolvedValue(await Project.load(folder))
    const flow = await run('flow', 'info', 'demo')
    expect(flow.out).toMatch(/Flow  \/  demo[\s\S]*nimba flow run demo[\s\S]*run_tests · blocked[\s\S]*Missing metadata\./)
    expect(JSON.parse((await run('flow', 'info', 'demo', '--json')).out)).toMatchObject({ ok: false, steps: [{ status: 'error' }] })
    expect((await run('task', 'info', 'run_tests')).out).toMatch(/Task  \/  run_tests[\s\S]*Options  ·  \d+/)
    expect(JSON.parse((await run('task', 'info', 'run_tests', '--json')).out)).toMatchObject({ name: 'run_tests' })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('keeps preview counts on stdout and names the conversion that needs review on stderr', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'nimba-import-'))
  try {
    await writeFile(join(folder, 'cumulusci.yml'), 'tasks: { custom: { class_path: tasks.custom.Custom } }')
    const preview = await run('import', folder, '--dry-run')
    expect(preview.out).toContain('Import preview')
    expect(preview.out).toMatch(/Tasks +0\nComplete flows +0/)
    expect(preview.err).toContain('! task custom')
    const json = await run('import', folder, '--dry-run', '--json')
    expect(JSON.parse(json.out)).toMatchObject({ written: false, omissions: [{ name: 'custom' }] })
    expect(json.err).toBe('')
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('reports blocked recovery without claiming a repair or adding formatting to JSON', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'nimba-recover-'))
  try {
    const file = join(folder, 'failure.json')
    await writeFile(file, JSON.stringify({
      version: 1, flow: 'ci_validate_source', outcome: 'incomplete', cleanup: 'unknown',
      run: { repository: 'org/repo', id: '1', attempt: 1, job: 'source' },
      revision: { base: 'a'.repeat(40), head: 'b'.repeat(40), tested: 'c'.repeat(40) },
      evidence: [{ id: 'E1', phase: 'setup', code: 'SCRATCH_CREATE_FAILED' }],
    }))
    const report = await run('recover', file)
    expect(report.out).toMatch(/Recovery · blocked[\s\S]*Evidence +E1\nModel requests +0/)
    expect(JSON.parse((await run('recover', file, '--json')).out)).toMatchObject({ outcome: 'blocked', requests: 0 })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('shows each Publisher step with its release title and counts only work from this run', async () => {
  const release = await publishRelease('1.2.3')
  const close: (() => Promise<unknown>)[] = []
  vi.spyOn(Org, 'connect').mockImplementation(async (_, guards) => {
    const server = await localOrg(answerSteps, { guards: [...guards ?? []] })
    close.push(server.close)
    return server.org
  })
  try {
    const args = ['publisher', 'install', release.folder, '--org', 'dev']
    const first = await run(...args)
    expect(first.out).toBe('Installed.\n')
    expect(first.err).toMatch(/✓ 1 +Give you access[\s\S]*✓ 2 +Set up the sales team[\s\S]*✓ 2 done/)
    expect(first.err.match(/Install in dev/g)).toHaveLength(1)
    expect(first.err).not.toMatch(/Executing step|Setup.run|\x1b/)
    const again = await run(...args)
    expect(again.err).not.toMatch(/Give you access|Set up the sales team|2 done/)
  } finally {
    await Promise.all(close.map(stop => stop()))
    await release.remove()
  }
})
