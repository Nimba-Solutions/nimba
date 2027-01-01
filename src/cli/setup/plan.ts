import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ClientId } from '@db-lyon/flowkit/clients'
import { applyFilePlan, type FileChange } from '@db-lyon/flowkit/onboarding'
import { NimbaError } from '../../errors.js'
import { feedbackMode, setFeedbackMode } from '../../feedback/index.js'
import { planImport } from '../../import/index.js'
import { configFromSfdx, filesOf, projectName } from '../new-project.js'
import { complete, folderName } from '../project.js'
import { clients, configure, read, type Access } from './clients.js'

export type Setup = {
  name?: string; clients?: ClientId[]; access?: Access; guidance?: boolean
  fixes?: boolean; feedback?: 'off' | 'defer'; remove?: boolean
  dryRun?: boolean; yes?: boolean; json?: boolean
}
export function projectKind(root: string) {
  const has = (file: string) => existsSync(join(root, file))
  return has('nimba.yml') ? 'Nimba' : has('cumulusci.yml') ? 'CumulusCI' : has('sfdx-project.json') ? 'Salesforce DX' : 'New project'
}

const instructions = `<!-- nimba:begin -->
## Salesforce development

Inspect flows with plan_flow in plan mode or search and describe in owner mode. Check the target org and write policy before changing Salesforce. Prefer the project's own flows. Use a scratch org for experiments.

In owner mode, use start_run and watch_run for authorized background work. Review interrupted runs before retrying a Salesforce write. Never include customer data, source or credentials in feedback.
<!-- nimba:end -->
`

function guide(root: string, path: string, remove: boolean) {
  const before = read(join(root, path))
  const content = before ?? ''
  const block = instructions.replaceAll('\n', content.includes('\r\n') ? '\r\n' : '\n')
  if (content.includes('<!-- nimba:begin -->') && !content.includes(block))
    throw new NimbaError('GUIDE_CHANGED', 'Review the edited Nimba guidance in ' + path + '.')
  const after = remove ? content.replace(block, '') || null : content.includes(block) ? before
    : content + (content && !content.endsWith('\n') ? '\n' : '') + block
  return { path, before, after }
}

async function projectFiles(root: string, options: Setup, warnings: string[]): Promise<Record<string, string>> {
  const kind = projectKind(root)
  if (options.remove || kind === 'Nimba') {
    if (options.fixes !== undefined) throw new NimbaError('EXISTING_CONFIG', 'Set fix in the existing nimba.yml after reviewing its model configuration.')
    return {}
  }
  if (kind === 'CumulusCI') {
    const { text, report } = planImport(root)
    if (report.incomplete.length || report.omissions.length)
      warnings.push(`${report.incomplete.length} incomplete flows, ${report.omissions.length} omissions. Review nimba import --dry-run before executing imported flows.`)
    return { 'nimba.yml': text }
  }
  const name = options.name ?? folderName(root)
  if (!projectName.safeParse(name).success) throw new NimbaError('PROJECT_NAME', 'Supply a project name with --name using letters, digits, underscores or hyphens.')
  if (kind === 'Salesforce DX') return { 'nimba.yml': configFromSfdx(root, name) }
  return filesOf(await complete({ name }, root, false))
}

export async function planSetup(root: string, options: Setup) {
  const warnings: string[] = []
  const files = await projectFiles(root, options, warnings)
  if (files['nimba.yml'] && options.fixes) files['nimba.yml'] += '\nfix: true\n'
  if (options.fixes) warnings.push('Automatic fixes can edit Apex, use scratch orgs and send source to your configured model provider.')
  const changes: FileChange[] = []
  const kept: string[] = []
  for (const [path, after] of Object.entries(files)) {
    if (existsSync(join(root, path))) kept.push(path)
    else changes.push({ path, before: null, after })
  }
  const current = clients(root)
  const selected = options.clients ?? (options.remove ? current.filter(c => c.state === 'managed').map(c => c.id) : [])
  if (options.access && !selected.length) throw new NimbaError('CLIENT_REQUIRED', 'Choose clients with --clients before setting --access.')
  changes.push(...configure(root, selected, options.access, !!options.remove))
  if (options.guidance || options.remove) {
    const guides = options.remove && !options.clients ? ['AGENTS.md', 'CLAUDE.md']
      : [...new Set((selected.length ? selected : ['codex']).map(id => id === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'))]
    for (const path of guides) {
      if (options.remove && current.some(c => !selected.includes(c.id) && c.state !== 'absent' &&
        (c.id === 'claude' ? 'CLAUDE.md' : 'AGENTS.md') === path)) continue
      const change = guide(root, path, !!options.remove)
      if (change.before !== change.after && !(options.remove && change.before === '')) changes.push(change)
    }
  }
  const previous = feedbackMode(root)
  const feedback = options.feedback ?? previous
  await applyFilePlan(root, changes, { dryRun: true })
  const summary = {
    project: projectKind(root), kept, warnings, feedback, feedbackChanged: feedback !== previous,
    clients: selected, access: options.access,
    files: changes.map(c => ({ path: c.path, action: c.after === null ? 'remove' : c.before === null ? 'create' : 'update' })),
  }
  async function apply() {
    if (options.dryRun) throw new NimbaError('PREVIEW', 'Cannot apply a preview.')
    if (feedbackMode(root) !== previous) throw new NimbaError('SETTINGS_CHANGED', 'Feedback settings changed. Run setup again.')
    if (feedback !== previous) setFeedbackMode(root, feedback)
    try { await applyFilePlan(root, changes) }
    catch (error) {
      if (feedback !== previous && feedbackMode(root) === feedback) setFeedbackMode(root, previous)
      throw error
    }
  }
  return { summary, apply }
}
