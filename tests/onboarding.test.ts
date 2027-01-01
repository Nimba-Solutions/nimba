import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Command } from 'commander'
import { load } from 'js-yaml'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clients } from '../src/cli/setup/clients.js'
import { initCommand } from '../src/cli/setup/init.js'
import { planSetup, type Setup } from '../src/cli/setup/plan.js'
import { feedbackMode, setFeedbackMode } from '../src/feedback/index.js'

let sandbox: string
let root: string
let home: string
const file = (name: string) => join(root, name)
const read = (name: string) => readFileSync(file(name), 'utf8')
function write(name: string, content: string) {
  mkdirSync(dirname(file(name)), { recursive: true })
  writeFileSync(file(name), content)
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'nimba-setup-'))
  root = join(sandbox, 'Example')
  home = join(sandbox, 'home')
  mkdirSync(home)
  mkdirSync(root)
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(key, home)
  vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  expect(homedir()).toBe(home)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(sandbox, { recursive: true, force: true })
})

it('previews Salesforce skill links without installing skills or requiring an MCP client', async () => {
  const previewLinks = await preview('--sf-skills')
  expect(previewLinks.skillLinks).toBe('https://github.com/forcedotcom/sf-skills')
  expect(previewLinks.files).toContainEqual({ path: 'AGENTS.md', action: 'create' })
  expect(readdirSync(root)).toEqual([])
  await apply({ guidance: true })
  const original = read('AGENTS.md')
  expect(original).not.toContain('sf-skills')
  const files = readdirSync(root)
  await apply({ sfSkills: true })
  const guidance = read('AGENTS.md')
  expect(guidance).toContain(previewLinks.skillLinks + '/blob/main/skills/platform-apex-test-generate/SKILL.md')
  expect(guidance.match(/SKILL\.md/g)).toHaveLength(5)
  expect(guidance).not.toContain('npx')
  expect(readdirSync(root)).toEqual(files)
  expect((await apply({ sfSkills: true })).files).toEqual([])
  await apply({ remove: true, sfSkills: true })
  expect(read('AGENTS.md')).toBe(original)
  expect((await apply({ remove: true, sfSkills: true })).files).toEqual([])
})

it('removes only requested links and keeps edited guidance and client registrations intact', async () => {
  const team = 'Team rules\r\n'
  write('CLAUDE.md', team)
  await apply({ clients: ['codex', 'claude'], sfSkills: true })
  expect(read('CLAUDE.md')).toContain('## Salesforce skills\r\n')
  expect(read('AGENTS.md')).not.toContain('plan_flow')
  const removal = await preview('--remove', '--sf-skills', '--clients', 'claude')
  expect(removal.files).toEqual([{ path: 'CLAUDE.md', action: 'update' }])
  await apply({ clients: ['claude'], remove: true, sfSkills: true })
  expect(read('CLAUDE.md')).toBe(team)
  const links = read('AGENTS.md')
  write('AGENTS.md', links.replace('Write Apex tests', 'Team tests'))
  await expect(apply({ remove: true })).rejects.toMatchObject({ code: 'GUIDE_CHANGED' })
  expect(clients(root).filter(c => c.state === 'managed')).toHaveLength(2)
  write('AGENTS.md', links)
  await apply({ remove: true })
  expect(existsSync(file('AGENTS.md'))).toBe(false)
  expect(read('CLAUDE.md')).toBe(team)
})

it('keeps shared guidance until the last client is removed', async () => {
  await apply({ clients: ['codex', 'cursor'], guidance: true, sfSkills: true })
  await apply({ clients: ['codex'], remove: true })
  expect(read('AGENTS.md')).toContain('plan_flow')
  expect(read('AGENTS.md')).toContain('sf-skills')
  await apply({ clients: ['cursor'], remove: true })
  expect(existsSync(file('AGENTS.md'))).toBe(false)
  await expect(planSetup(root, { access: 'owner' })).rejects.toMatchObject({ code: 'CLIENT_REQUIRED' })
})

async function apply(options: Setup) {
  const plan = await planSetup(root, options)
  await plan.apply()
  return plan.summary
}

async function preview(...args: string[]) {
  const command = new Command()
  initCommand(command)
  const output: string[] = []
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true })
  try {
    await command.parseAsync(['init', '--dry-run', '--json', ...args], { from: 'user' })
    return JSON.parse(output.join(''))
  } finally {
    cwd.mockRestore()
    stdout.mockRestore()
  }
}

it('previews a new checkout without creating files or enabling feedback', async () => {
  const result = await preview('--clients', 'codex,claude', '--feedback', 'defer', '--guidance')
  expect(result).toMatchObject({ project: 'New project', applied: false, feedback: 'defer', feedbackChanged: true })
  expect(result.files).toEqual(expect.arrayContaining(['nimba.yml', 'AGENTS.md', 'CLAUDE.md', '.mcp.json', '.codex/config.toml']
    .map(path => ({ path, action: 'create' }))))
  expect(readdirSync(root)).toEqual([])
  expect(readdirSync(home)).toEqual([])
  await expect((await planSetup(root, { dryRun: true })).apply()).rejects.toMatchObject({ code: 'PREVIEW' })
})

it('keeps existing files when creating a project and makes subsequent setup a no-op', async () => {
  write('README.md', 'Local notes')
  const options: Setup = { clients: ['codex', 'claude', 'cursor', 'vscode'], guidance: true, feedback: 'defer' }
  expect((await apply(options)).kept).toContain('README.md')
  expect(read('README.md')).toBe('Local notes')
  expect(load(read('nimba.yml'))).toMatchObject({ project: { name: 'Example', source_format: 'sfdx' } })
  expect(JSON.parse(read('orgs/dev.json'))).toMatchObject({ edition: 'Developer' })
  expect(clients(root).map(c => c.access)).toEqual(['plan', 'plan', 'plan', 'plan'])
  expect(await apply(options)).toMatchObject({ project: 'Nimba', files: [], feedbackChanged: false })
  expect(feedbackMode(root)).toBe('defer')
  await apply({ clients: ['codex', 'claude'], access: 'owner' })
  expect(clients(root).map(c => c.access)).toEqual(['owner', 'owner', 'plan', 'plan'])
  expect(JSON.parse(read('.mcp.json')).mcpServers.nimba.args).toEqual(['mcp', '--client', 'claude'])
  expect(feedbackMode(root)).toBe('defer')
  await apply({ feedback: 'off' })
  expect(feedbackMode(root)).toBe('off')
})

it('adopts the default DX package without scaffolding or replacing the DX file', async () => {
  const dx = JSON.stringify({ namespace: 'sample', packageDirectories: [{ path: 'src', package: 'Tools', default: true }] })
  write('sfdx-project.json', dx)
  expect(await apply({ name: 'Local' })).toMatchObject({ project: 'Salesforce DX', files: [{ path: 'nimba.yml' }] })
  expect(load(read('nimba.yml'))).toMatchObject({ project: { name: 'Local', package: { name: 'Tools', namespace: 'sample' } } })
  expect(read('sfdx-project.json')).toBe(dx)
})

it('prefers CumulusCI over DX and reports import omissions without changing the original', async () => {
  const source = readFileSync(join(import.meta.dirname, 'fixtures', 'cumulusci.yml'), 'utf8')
  write('cumulusci.yml', source)
  write('sfdx-project.json', '{}')
  const summary = await apply({})
  expect(summary.project).toBe('CumulusCI')
  expect(summary.warnings.join(' ')).toContain('nimba import')
  expect(load(read('nimba.yml'))).toMatchObject({ project: { name: 'Sample' } })
  expect(read('cumulusci.yml')).toBe(source)
  expect((await apply({})).files).toEqual([])
})

it('preserves an existing manifest, JSONC comments, unrelated servers and handwritten guidance on removal', async () => {
  const original = '# Keep my configuration\nproject:\n  name: Existing\n'
  write('nimba.yml', original)
  write('.vscode/mcp.json', '{\n  // Other tools\n  "servers": { "sf": { "command": "sf" }, },\n}\n')
  write('AGENTS.md', 'Team instructions\r\n')
  await apply({ clients: ['vscode', 'claude'], guidance: true })
  expect(read('.vscode/mcp.json')).toContain('// Other tools')
  expect(clients(root).find(c => c.id === 'vscode')).toMatchObject({ state: 'managed', salesforce: true })
  await apply({ remove: true })
  expect(read('nimba.yml')).toBe(original)
  expect(read('AGENTS.md')).toBe('Team instructions\r\n')
  expect(read('.vscode/mcp.json')).toContain('// Other tools')
  expect(read('.vscode/mcp.json')).toContain('"sf"')
  expect(read('.vscode/mcp.json')).not.toContain('nimba')
  expect(existsSync(file('.mcp.json'))).toBe(false)
  expect(existsSync(file('CLAUDE.md'))).toBe(false)
  expect((await apply({ remove: true })).files).toEqual([])
})

it('detects personal settings without printing or duplicating them', async () => {
  const personal = JSON.stringify({ mcpServers: { nimba: { command: 'nimba', args: ['mcp'] } }, token: 'private-value' })
  const path = join(home, '.claude.json')
  writeFileSync(path, personal)
  expect(clients(root).find(c => c.id === 'claude')).toMatchObject({ state: 'personal', access: 'owner' })
  const result = await preview('--clients', 'claude')
  expect(JSON.stringify(result)).not.toMatch(/private-value|\.claude\.json/)
  await expect(planSetup(root, { clients: ['claude'], access: 'plan' })).rejects.toMatchObject({ code: 'CLIENT_CONFLICT' })
  await apply({ clients: ['claude'] })
  expect(existsSync(file('.mcp.json'))).toBe(false)
  expect(readFileSync(path, 'utf8')).toBe(personal)
})

it('leaves conflicting project registrations untouched during setup and removal', async () => {
  const original = '{"mcpServers":{"nimba":{"command":"custom"}}}'
  write('.mcp.json', original)
  for (const remove of [true, false]) {
    await expect(apply({ clients: ['claude'], remove })).rejects.toMatchObject({ code: 'CLIENT_CONFLICT' })
  }
  expect(read('.mcp.json')).toBe(original)
  expect(readdirSync(root)).toEqual(['.mcp.json'])
})

it('restores feedback after a stale file blocks setup and preserves newer preferences', async () => {
  const plan = await planSetup(root, { feedback: 'defer', clients: ['claude'] })
  write('.mcp.json', '{}')
  await expect(plan.apply()).rejects.toThrow(/changed/i)
  expect(feedbackMode(root)).toBe('off')
  expect(readdirSync(root)).toEqual(['.mcp.json'])
  setFeedbackMode(root, 'defer')
  await expect(plan.apply()).rejects.toMatchObject({ code: 'SETTINGS_CHANGED' })
  expect(feedbackMode(root)).toBe('defer')
})

it('keeps all registrations when a concurrent edit blocks managed removal', async () => {
  await apply({ clients: ['claude', 'codex'], guidance: true })
  const removal = await planSetup(root, { remove: true })
  const updated = read('CLAUDE.md').replace('Salesforce development', 'Team policy')
  write('CLAUDE.md', updated)
  await expect(removal.apply()).rejects.toThrow(/changed/i)
  expect(read('CLAUDE.md')).toBe(updated)
  expect(clients(root).filter(c => c.state === 'managed')).toHaveLength(2)
  await expect(apply({ remove: true })).rejects.toMatchObject({ code: 'GUIDE_CHANGED' })
})
