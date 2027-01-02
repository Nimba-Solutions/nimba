import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ClientId } from '@db-lyon/flowkit/clients'
import { applyFilePlan, type FileChange } from '@db-lyon/flowkit/onboarding'
import { NimbaError } from '../../errors.js'
import { groundingGuide } from '../../grounding/instructions.js'
import { feedbackMode, setFeedbackMode } from '../../feedback/index.js'
import { planImport } from '../../import/index.js'
import { configFromSfdx, filesOf, projectName } from '../new-project.js'
import { complete, folderName } from '../project.js'
import { clients, configure, read, type Access } from './clients.js'

export type Setup = {
  name?: string; clients?: ClientId[]; access?: Access; guidance?: boolean; sfSkills?: boolean
  fixes?: boolean; feedback?: 'off' | 'defer'; remove?: boolean
  dryRun?: boolean; yes?: boolean; json?: boolean
}
export function projectKind(root: string) {
  const has = (file: string) => existsSync(join(root, file))
  return has('nimba.yml') ? 'Nimba' : has('cumulusci.yml') ? 'CumulusCI' : has('sfdx-project.json') ? 'Salesforce DX' : 'New project'
}

const original = `<!-- nimba:begin -->
## Salesforce development

Inspect flows with plan_flow in plan mode or search and describe in owner mode. Check the target org and write policy before changing Salesforce. Prefer the project's own flows. Use a scratch org for experiments.

In owner mode, use start_run and watch_run for authorized background work. Review interrupted runs before retrying a Salesforce write. Never include customer data, source or credentials in feedback.
<!-- nimba:end -->
`

const instructions = original.replace('In owner mode,', groundingGuide + '\n\nIn owner mode,')

const library = 'https://github.com/forcedotcom/sf-skills'
const skills = `<!-- nimba:sf-skills:begin -->
## Salesforce skills

Use these references when planning changes. Check which skills your client has before invoking one. Ask before installing a skill or running its scripts. Follow the project's org and write policies.

- [Write Apex tests](${library}/blob/main/skills/platform-apex-test-generate/SKILL.md)
- [Build a SOQL query](${library}/blob/main/skills/platform-soql-query/SKILL.md)
- [Create a Salesforce Flow](${library}/blob/main/skills/automation-flow-generate/SKILL.md)
- [Build a Lightning web component](${library}/blob/main/skills/experience-lwc-generate/SKILL.md)
- [Define a permission set](${library}/blob/main/skills/platform-permission-set-generate/SKILL.md)
<!-- nimba:sf-skills:end -->
`

function guide(root: string, path: string, options: Setup) {
  const before = read(join(root, path))
  let content = before ?? ''
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const blocks = []
  if (options.guidance || (options.remove && !options.sfSkills)) blocks.push(instructions)
  if (options.sfSkills || options.remove) blocks.push(skills)
  for (const template of blocks) {
    const block = template.replaceAll('\n', newline)
    if (template === instructions) content = content.replace(original.replaceAll('\n', newline), block)
    const rest = content.replace(block, '')
    const opening = template.slice(0, template.indexOf('\n'))
    const closing = template.slice(template.lastIndexOf('<!--')).trim()
    if (rest.includes(opening) || rest.includes(closing))
      throw new NimbaError('GUIDE_CHANGED', 'Review the edited Nimba guidance in ' + path + '.')
    if (options.remove) content = rest
    else if (rest === content) content += (content && !content.endsWith('\n') ? newline : '') + block
  }
  return { path, before, after: content || null }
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
  const linksOnly = options.remove && options.sfSkills
  if (!linksOnly) changes.push(...configure(root, selected, options.access, !!options.remove))
  if (options.guidance || options.sfSkills || options.remove) {
    const guides = options.remove && !options.clients ? ['AGENTS.md', 'CLAUDE.md']
      : [...new Set((selected.length ? selected : ['codex']).map(id => id === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'))]
    for (const path of guides) {
      if (options.remove && !linksOnly && current.some(c => !selected.includes(c.id) && c.state !== 'absent' &&
        (c.id === 'claude' ? 'CLAUDE.md' : 'AGENTS.md') === path)) continue
      const change = guide(root, path, options)
      if (change.before !== change.after && !(options.remove && change.before === '')) changes.push(change)
    }
  }
  const previous = feedbackMode(root)
  const feedback = options.feedback ?? previous
  await applyFilePlan(root, changes, { dryRun: true })
  const summary = {
    project: projectKind(root), kept, warnings, feedback, feedbackChanged: feedback !== previous,
    clients: linksOnly ? [] : selected, access: options.access,
    skillLinks: options.sfSkills && !options.remove ? library : undefined,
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
