import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flowAudit } from '../src/grounding/flow-audit.js'
import { metadata } from '../src/grounding/catalog.js'

let project: string
let root: string
const path = 'desk/main/default/flows/Assignment.flow-meta.xml'
const legacy = 'ops/flows/Review.flow'
const lookup = '<recordLookups><name>GetContact</name></recordLookups>'
const xml = '<Flow>' + lookup + '</Flow>'

async function add(name: string, content: string | Buffer) {
  await mkdir(dirname(join(project, name)), { recursive: true })
  await writeFile(join(project, name), content)
}
function commit() {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=test@example.org', '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args],
  { cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'Base flows')
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-flow-audit-'))
  project = join(root, 'nested project')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, root)
  await add('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'desk' }, { path: 'ops' }] }))
  await add(path, xml)
  await add(legacy, '<Flow/>')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('checks both Flow formats and respects package and ignore boundaries without invoking Git', async () => {
  vi.stubEnv('NIMBA_POLICY', JSON.stringify({ scripts: 'deny' }))
  await add('ops/classes/NotAFlow.cls', 'ghp_sensitive')
  await add('extras/flows/Invalid.flow-meta.xml', '<broken>')
  await add('desk/flows/Ignored.flow-meta.xml', '<broken>')
  await add('.forceignore', 'desk/flows/Ignored.flow-meta.xml\n')
  const result = await flowAudit(project)
  expect(result.scanned).toBe(2)
  expect(result.findings).toContainEqual(expect.objectContaining({ path, status: 'current', rule: 'missing-fault-path', element: 'GetContact' }))
  await expect(flowAudit(project, 'HEAD')).rejects.toMatchObject({ code: 'POLICY_DENIED' })
})

it('counts new findings beyond the displayed page and keeps the order stable', async () => {
  commit()
  await add(path, '<Flow>' + lookup + lookup.replace('GetContact', 'GetLead') + '</Flow>')
  const request = { checkFlows: true, since: 'HEAD', limit: 1 } as const
  expect(await metadata(project, request)).toMatchObject({ total: 2, introduced: 1, truncated: true, items: [{ status: 'new' }] })
  expect(await metadata(project, { ...request, offset: 1 })).toMatchObject({ introduced: 1, truncated: false, items: [{ status: 'existing' }] })
})

it('matches unchanged issues after line shifts without borrowing from other paths or elements', async () => {
  commit()
  await add(path, '<Flow>\n\n' + lookup + lookup.replace('GetContact', 'GetLead') + '</Flow>')
  await add('desk/flows/Copy.flow-meta.xml', xml)
  const result = await flowAudit(project, 'HEAD')
  expect(result.scanned).toBe(3)
  const missing = result.findings.filter(f => f.rule === 'missing-fault-path')
  expect(missing).toContainEqual(expect.objectContaining({ path, element: 'GetContact', status: 'existing', line: 3 }))
  expect(missing).toContainEqual(expect.objectContaining({ path, element: 'GetLead', status: 'new' }))
  expect(missing).toContainEqual(expect.objectContaining({ path: 'desk/flows/Copy.flow-meta.xml', status: 'new' }))
})

it('refuses invalid XML in either revision and unavailable history', async () => {
  await add(path, '<Flow><broken></Flow>')
  commit()
  await expect(flowAudit(project)).rejects.toMatchObject({ code: 'METADATA_XML' })
  await add(path, xml)
  await expect(flowAudit(project, 'HEAD')).rejects.toMatchObject({ code: 'METADATA_XML' })
  await expect(flowAudit(project, 'HEAD~1')).rejects.toMatchObject({ code: 'METADATA_HISTORY' })
  await expect(flowAudit(project, '--help')).rejects.toMatchObject({ code: 'METADATA_HISTORY' })
})

it('matches each previous occurrence only once within the same element', async () => {
  const constant = (text: string) => '<Flow><constants><name>RecordId</name><value><stringValue>' + text +
    '</stringValue></value></constants></Flow>'
  await add(path, constant('001000000000001AAA'))
  commit()
  await add(path, constant('\n001000000000001AAA\n001000000000002AAA'))
  const result = await flowAudit(project, 'HEAD')
  expect(result.findings.filter(item => item.rule === 'hardcoded-id').map(item => item.status)).toEqual(['existing', 'new'])
  expect(JSON.stringify(result)).not.toContain('00100000000000')
})

it('screens historical Flow contents and marks unchanged current issues as existing', async () => {
  await add(legacy, '<Flow><password>private</password></Flow>')
  commit()
  await add(legacy, '<Flow/>')
  await expect(flowAudit(project, 'HEAD')).rejects.toMatchObject({ code: 'METADATA_PARTIAL' })
  await add('.forceignore', legacy + '\n')
  const result = await flowAudit(project, 'HEAD')
  expect(result.scanned).toBe(1)
  expect(result.findings).toContainEqual(expect.objectContaining({ path, status: 'existing', rule: 'missing-fault-path' }))
})

it('refuses skipped, unreadable and linked Flow source instead of returning a clean audit', async () => {
  await add(path, '<Flow><password>private</password></Flow>')
  await expect(flowAudit(project)).rejects.toMatchObject({ code: 'METADATA_PARTIAL' })
  await add(path, Buffer.from([0xff, 0xff]))
  await expect(flowAudit(project)).rejects.toMatchObject({ code: 'METADATA_SCAN_FAILED' })
  await add(path, xml)
  await link(join(project, path), join(root, 'copy'))
  await expect(flowAudit(project)).rejects.toMatchObject({ code: 'METADATA_PARTIAL' })
  await rm(join(root, 'copy'))
  await symlink(join(project, 'ops', 'flows'), join(project, 'desk', 'flows'), 'junction')
  await expect(flowAudit(project)).rejects.toMatchObject({ code: 'METADATA_PARTIAL' })
})

it('honors cancellation and rejects sensitive Flow paths without disclosing their names', async () => {
  await expect(flowAudit(project, undefined, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
  await add('desk/flows/ghp_secret.flow-meta.xml', xml)
  const pending = flowAudit(project)
  await expect(pending).rejects.toMatchObject({ code: 'METADATA_PARTIAL' })
  await expect(pending).rejects.not.toThrow(/ghp_secret/)
})
