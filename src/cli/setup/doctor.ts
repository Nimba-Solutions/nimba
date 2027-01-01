import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Command } from 'commander'
import { status, invoke } from '../../daemon/client.js'
import type { OrgDetails } from '../../daemon/org-actions.js'
import { feedbackMode } from '../../feedback/index.js'
import { OrgRecords } from '../../orgs/records.js'
import { OrgName } from '../../orgs/definitions.js'
import { settings } from '../../policy.js'
import { heading, printJson, table } from '../terminal.js'
import { clients, type Access } from './clients.js'
import { projectKind } from './plan.js'
import { verifyProject } from './verify.js'

export function onPath(name: string) {
  const suffixes = process.platform === 'win32' ? ['.cmd', '.exe', '.bat'] : ['']
  return (process.env.PATH || '').split(delimiter).filter(Boolean).some(dir => suffixes.some(ext => {
    try {
      accessSync(join(dir, name + ext), constants.X_OK)
      return true
    } catch { return false }
  }))
}

async function checkServer(mode: Access, flow: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, '../index.js'), 'mcp', '--access', mode],
    stderr: 'ignore', env: Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string,string] => pair[1] !== undefined)),
  })
  const client = new Client({ name: 'nimba-doctor', version: '1' })
  try {
    await client.connect(transport, { timeout: 15000 })
    const names = (await client.listTools()).tools.map(tool => tool.name)
    const plan = mode === 'plan'
    if (plan ? names.includes('run_flow') || !names.includes('plan_flow') : !names.includes('search') || !names.includes('describe')) return false
    const call = async (name: string, args: Record<string, string>) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 })
      return !result.isError
    }
    return plan ? await call('plan_flow', { flow }) : await call('search', { text: flow }) && await call('describe', { name: flow })
  } finally { await client.close() }
}

async function examine(root: string, options: { org?: string; mcp?: boolean }) {
  const checks: { name: string; state: 'ok' | 'info' | 'error'; detail: string }[] = []
  const add = (name: string, detail: string, state: 'ok' | 'info' | 'error' = 'ok') => { checks.push({ name, state, detail }) }
  const found = clients(root)
  const kind = projectKind(root)
  add('Project', kind === 'Nimba' ? kind : kind + ' · run nimba init', kind === 'Nimba' ? 'ok' : 'error')
  add('Node.js', process.versions.node)
  const installed = onPath('nimba')
  add('CLI', installed ? 'On PATH' : 'Add nimba to PATH and restart your client.', installed ? 'ok' : found.some(c => c.access) ? 'error' : 'info')
  add('Salesforce CLI', onPath('sf') ? 'On PATH' : 'Install sf for browser login.', 'info')
  for (const client of found) {
    if (!client.detected && client.state === 'absent') continue
    const problem = ['conflict','invalid','duplicate'].includes(client.state)
    add(client.label, client.state + (client.access ? ' · ' + client.access : '') +
      (problem ? ' · review ' + client.path + ' and personal settings' : '') +
      (client.salesforce ? ' · Salesforce integration detected' : ''), problem ? 'error' : client.access ? 'ok' : 'info')
  }
  if (!found.some(c => c.access)) add('MCP clients', 'None registered. Choose clients with nimba init.', 'info')
  if (kind !== 'Nimba') return checks
  const verified = await verifyProject(root)
  if (verified.ok) add('Flow', verified.flow + ' · ' + verified.steps + ' steps')
  else add('Flow', verified.message, 'error')
  try {
    const { entries } = settings(root)
    add('Permissions', (['scripts','plugins','apex','modelData'] as const).map(k => k + ' ' + entries[k].value).join(' · '))
    add('Feedback', feedbackMode(root) === 'off' ? 'Off' : 'Local drafts')
  } catch { add('Permissions', 'Review nimba settings list and local feedback settings.', 'error') }
  try {
    const daemon = await status()
    add('Daemon', daemon.running ? 'Running' : 'Starts on demand', daemon.running ? 'ok' : 'info')
  } catch { add('Daemon', 'Check nimba status. Stop an idle daemon after changing versions or environment settings.', 'error') }
  const records = new OrgRecords(root)
  const target = options.org ?? records.read().default
  if (target === undefined) add('Org', 'No default org. Use --org to check a login.', 'info')
  else {
    if (!OrgName.safeParse(target).success) add('Org', 'Use a project alias.', 'error')
    else {
      const record = records.get(target) ?? new OrgRecords(undefined).get(target)
      if (record?.state === 'created' && Date.parse(record.expires) <= Date.now()) add('Org', 'Scratch org expired.', 'error')
      else if (!options.org) add('Default org', target + ' · use --org to verify the login', 'info')
      else if (!record || record.state === 'creating') add('Org', 'No connected org with that name. Check nimba org list.', 'error')
      else try {
        const result = await invoke<OrgDetails>(root, { kind: 'details', username: record.username })
        add('Org', target + ' · ' + result.kind)
      } catch { add('Org', 'Could not verify the login. Check authorization and network access.', 'error') }
    }
  }
  if (options.mcp && verified.ok) {
    const modes = new Set(found.flatMap(c => c.access ? [c.access] : []))
    if (!modes.size) modes.add('plan')
    for (const mode of modes) {
      const ok = await checkServer(mode, verified.flow).catch(() => false)
      add('MCP · ' + mode, ok ? 'Server inspected ' + verified.flow : 'Check the project, plugin approvals and daemon status.', ok ? 'ok' : 'error')
    }
  }
  return checks
}

export function doctorCommand(program: Command) {
  program.command('doctor').description('Check project, client and daemon settings.')
    .option('--org <alias>', 'verify the login of a connected project org without creating one')
    .option('--mcp', 'connect a test MCP client to this CLI and inspect a flow in this trusted project')
    .option('--json', 'print structured results')
    .action(async (options: { org?: string; mcp?: boolean; json?: boolean }) => {
      const root = process.cwd()
      const checks = await examine(root, options)
      const ok = checks.every(c => c.state !== 'error')
      if (options.json) printJson({ root, ok, checks })
      else {
        heading('Nimba   /   ' + root)
        table(checks.map(c => [(c.state === 'ok' ? '✓ ' : c.state === 'info' ? '· ' : '× ') + c.name, c.detail]))
      }
      if (!ok) process.exitCode = 1
    })
}
