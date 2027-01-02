import { execFileSync } from 'node:child_process'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { inventory } from '../src/grounding/catalog.js'
import { changes } from '../src/grounding/changes.js'
import { flowAudit } from '../src/grounding/flow-audit.js'
import { writeFiles } from './metadata.js'

let root: string
let project: string
const cls = 'desk/classes/Shift.cls'
const caller = 'desk/classes/Schedule.cls'
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=test@example.org', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args,
], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-changes-'))
  project = join(root, 'nested project')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, root)
  await writeFiles(project, {
    'sfdx-project.json': JSON.stringify({ packageDirectories: [{ path: 'desk' }, { path: 'ops' }] }),
    [cls]: 'public class Shift {}',
    [caller]: 'public class Schedule { Shift today; }',
    'ops/classes/Helper.cls': 'public class Helper {}',
    '.gitignore': 'desk/classes/Ignore.cls\n',
  })
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'Initial source')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function preview(base = 'HEAD') {
  return changes(project, (await inventory(project)).entries, base)
}

it('distinguishes an empty comparison from a missing base or an invalid option', async () => {
  await writeFiles(root, { 'desk/classes/Outside.cls': 'class Outside {}', 'nested project/README.md': 'Notes' })
  expect(await preview()).toEqual({ base: git('rev-parse', 'HEAD'), components: [], selectedNames: [], removed: [], unsupported: [], warnings: [] })
  for (const ref of ['no-such-branch', 'HEAD~1', '--help', 'main..HEAD']) {
    await expect(preview(ref)).rejects.toMatchObject({ code: 'METADATA_HISTORY' })
  }
})

it('selects committed, staged, unstaged and untracked files across packages using project-relative paths', async () => {
  await writeFiles(project, { [cls]: 'public class Shift { Integer size; }' })
  git('commit', '-qam', 'Edit shift')
  await writeFiles(project, { [caller]: 'public class Schedule {}' })
  git('add', '.')
  await writeFiles(project, {
    'ops/classes/Helper.cls': 'public class Helper { String name; }',
    'desk/classes/Visit.cls': 'public class Visit {}',
    'desk/classes/Ignore.cls': 'public class Ignore {}',
  })
  const { entries } = await inventory(project)
  for (const { item } of entries) item.paths = item.paths.map(path => path.replaceAll('/', '\\'))
  const result = await changes(project, entries, 'HEAD~1')
  expect(result.components).toEqual([caller, cls, 'desk/classes/Visit.cls', 'ops/classes/Helper.cls'])
  expect(result.selectedNames).toEqual(['Helper', 'Schedule', 'Shift', 'Visit'])
  expect(result.unsupported).toEqual([])
})

it('retains a renamed member’s callers and selects the replacement independently', async () => {
  const next = 'desk/classes/TimeSlot.cls'
  await rename(join(project, cls), join(project, next))
  await writeFiles(project, { [next]: 'public class TimeSlot {}' })
  const result = await preview()
  expect(result.removed).toEqual([cls])
  expect(result.components).toEqual([caller, next])
  expect(result.selectedNames).toEqual(['Schedule', 'TimeSlot'])
})

it('reports deleted members with no remaining callers and warns about uncovered package changes', async () => {
  await rm(join(project, caller))
  await writeFiles(project, {
    'desk/unindexed/Notice.unknown-meta.xml': '<Notice/>',
    'desk/classes/ghp_secret.cls': 'class Secret {}',
    '.forceignore': 'ignored\n',
  })
  const result = await preview()
  expect(result.removed).toEqual([caller])
  expect(result.unsupported).toEqual(['.forceignore', '[excluded path]', 'desk/unindexed/Notice.unknown-meta.xml'])
  expect(JSON.stringify(result)).not.toContain('ghp_secret')
  expect(result.components).toEqual([])
})

it('keeps duplicate API names scoped by file and warns about name-based test selection', async () => {
  await writeFiles(project, { 'ops/classes/Shift.cls': 'public class Shift {}' })
  const result = await preview()
  expect(result.components).toEqual(['ops/classes/Shift.cls'])
  expect(result.warnings.join(' ')).toMatch(/share an API name/)
})

it('honors cancellation and script policy, and rejects local Git filters', async () => {
  const { entries } = await inventory(project)
  await expect(changes(project, entries, 'HEAD', AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
  git('config', 'filter.project.clean', 'invalid-filter')
  await expect(changes(project, entries, 'HEAD')).rejects.toMatchObject({ code: 'METADATA_FILTER' })
  vi.stubEnv('NIMBA_POLICY', JSON.stringify({ scripts: 'deny' }))
  await expect(changes(project, entries, 'HEAD')).rejects.toMatchObject({ code: 'POLICY_DENIED' })
})

it('finds callers of a label removed from a file that still contains another label', async () => {
  const labels = 'desk/labels/CustomLabels.labels-meta.xml'
  const rule = 'desk/objects/Case/validationRules/Closed.validationRule-meta.xml'
  const xml = (value: string) => '<CustomLabels><labels><fullName>Open</fullName></labels>' + value + '</CustomLabels>'
  await writeFiles(project, {
    [labels]: xml('<labels><fullName>Closed</fullName></labels>'),
    [rule]: '<ValidationRule><errorConditionFormula>TEXT(Status) = $Label.Closed</errorConditionFormula></ValidationRule>',
  })
  git('add', '.')
  git('commit', '-qm', 'Add label references')
  await writeFiles(project, { [labels]: xml('') })
  expect((await preview()).components).toEqual([labels, rule])
})

it('reads only the linked worktree and refuses hidden index changes', async () => {
  const linked = join(root, 'worktree')
  git('worktree', 'add', '-q', '--detach', linked, 'HEAD')
  await writeFiles(project, { [cls]: 'class Shift { Integer count; }' })
  project = join(linked, 'nested project')
  await writeFiles(project, { [caller]: 'class Schedule {}' })
  expect((await preview()).components).toEqual([caller])
  git('-C', project, 'update-index', '--assume-unchanged', caller)
  await expect(preview()).rejects.toMatchObject({ code: 'METADATA_WORKTREE' })
})

it('ignores unrelated submodules in both comparisons and rejects a submodule inside a package', async () => {
  const gitlink = (path: string) => {
    git('update-index', '--add', '--cacheinfo', '160000', git('rev-parse', 'HEAD'), 'nested project/' + path)
    expect(git('-C', project, 'ls-files', '--stage', '--', path)).toMatch(/^160000 /)
  }
  gitlink('plugins/widget')
  await writeFiles(project, { 'desk/flows/Review.flow-meta.xml': '<Flow><runInMode>SystemModeWithoutSharing</runInMode></Flow>' })
  expect((await preview()).selectedNames).toEqual(['Review'])
  const audit = await flowAudit(project, 'HEAD')
  expect(audit.findings).toContainEqual(expect.objectContaining({ status: 'new', rule: 'system-without-sharing' }))
  gitlink('desk/widget')
  await expect(preview()).rejects.toMatchObject({ code: 'METADATA_WORKTREE' })
  await expect(flowAudit(project, 'HEAD')).rejects.toMatchObject({ code: 'METADATA_WORKTREE' })
}, 20000)
