import { InvalidArgumentError, Option, type Command } from 'commander'
import { projectClients, type ClientId } from '@db-lyon/flowkit/clients'
import { multiSelect, PromptCancelled, singleSelect } from '@db-lyon/flowkit/onboarding'
import { NimbaError } from '../../errors.js'
import { feedbackMode } from '../../feedback/index.js'
import { heading, note, print, printJson, success, table, warn } from '../terminal.js'
import { clients, ids } from './clients.js'
import { planSetup, projectKind, type Setup } from './plan.js'
import { verifyProject } from './verify.js'

function clientNames(input: string) {
  const names = [...new Set(input.split(',').map(s => s.trim()))]
  if (!names.every(name => Object.hasOwn(projectClients, name))) throw new InvalidArgumentError('Choose ' + ids.join(', ') + '.')
  return names as ClientId[]
}

async function wizard(root: string, options: Setup) {
  if (options.remove) return
  const kind = projectKind(root)
  heading('Nimba   /   ' + kind)
  const found = clients(root)
  const choices = found.filter(c => c.state === 'absent' || c.state === 'managed')
  for (const c of found) {
    if (c.salesforce) note(c.label + ' also has a Salesforce integration. Both can stay enabled.')
    if (!choices.includes(c)) note(c.label + ' · ' + c.state + ' registration. Keeping current settings.')
  }
  if (!options.clients && choices.length) options.clients = await multiSelect('Connect MCP clients in this checkout', choices.map(c => ({
    value: c.id, label: c.label, checked: c.detected && c.state === 'absent',
    hint: c.path + (c.access ? ' · ' + c.access + ' access' : c.detected ? ' · detected' : ''),
  })))
  if (options.clients?.length && !options.access) {
    options.access = await singleSelect<'owner' | 'plan'>('What can these MCP clients do?', [
      { value: 'plan', label: 'Observe runs and inspect plans', hint: 'No execution tools on this connection' },
      { value: 'owner', label: 'Run tasks, flows and queries', hint: 'Uses your Salesforce access and project write policy' },
    ])
  }
  const preferences = await multiSelect('Project preferences', [
    { value: 'guidance', label: 'Add agent guidance', hint: 'Project instructions for discovery and recovery', checked: !!options.guidance },
    { value: 'skills', label: 'Link Salesforce skills', hint: 'Add references to agent instructions without installing skills', checked: !!options.sfSkills },
    { value: 'feedback', label: 'Allow local feedback drafts', hint: 'Sending requires separate review', checked: (options.feedback ?? feedbackMode(root)) === 'defer' },
    ...kind === 'Nimba' ? [] : [{ value: 'fix', label: 'Enable automatic fixes', hint: 'May send Apex to your provider and edit files', checked: !!options.fixes }],
  ])
  options.guidance = preferences.includes('guidance')
  options.sfSkills = preferences.includes('skills')
  options.feedback = preferences.includes('feedback') ? 'defer' : 'off'
  if (kind !== 'Nimba') options.fixes = preferences.includes('fix')
}

async function setup(options: Setup) {
  const root = process.cwd()
  const interactive = !options.yes && !options.dryRun && !options.json && process.stdin.isTTY && process.stderr.isTTY
  if (!interactive && !options.yes && !options.dryRun)
    throw new NimbaError('SETUP_CONFIRM', 'Preview with nimba init --dry-run or pass --yes to apply your choices.')
  if (interactive) await wizard(root, options)
  const plan = await planSetup(root, options)
  const { project, files, warnings, feedbackChanged, feedback } = plan.summary
  if (!options.json) {
    heading((options.dryRun ? 'Preview' : 'Setup') + '   /   ' + project)
    table(files.map(({ action, path }) => [action, path]))
    if (plan.summary.skillLinks) note('Salesforce skills · links only · ' + plan.summary.skillLinks)
    if (feedbackChanged) note('Local feedback · ' + feedback)
    if (!files.length && !feedbackChanged) print('No changes needed.')
    for (const warning of warnings) warn(warning)
  }
  if (options.dryRun) {
    if (options.json) printJson({ ...plan.summary, applied: false })
    return
  }
  if (interactive && (files.length || feedbackChanged)) {
    const choice = await singleSelect('Apply these changes?', [{ value: 'yes', label: 'Apply' }, { value: 'no', label: 'Cancel' }])
    if (choice !== 'yes') throw new PromptCancelled()
  }
  await plan.apply()
  const verification = options.remove ? undefined : await verifyProject(root)
  if (options.json) printJson({ ...plan.summary, applied: true, verification })
  else {
    if (files.length || feedbackChanged) success('Setup saved.')
    if (verification?.ok) success('Project plan verified · ' + verification.flow + ' · ' + verification.steps + ' steps')
    else if (verification) warn(verification.message)
    if (plan.summary.clients.length && !options.remove) note('Restart the selected clients in this folder. Run nimba doctor --mcp to check the server.')
    if (!options.remove) note('Inspect your project with nimba flow list.')
  }
  if (verification && !verification.ok) process.exitCode = 1
}

export function initCommand(program: Command) {
  program.command('init').description('Set up a Salesforce project and its coding agents.')
    .option('--name <name>', 'name for a new or imported DX project')
    .option('--clients <list>', 'comma-separated project clients: codex, claude, cursor, vscode', clientNames)
    .addOption(new Option('--access <mode>', 'MCP tools for selected clients (new connections default to plan)').choices(['plan', 'owner']))
    .option('--guidance', 'add project instructions for agents')
    .option('--sf-skills', 'link Salesforce skills in agent instructions without installing them')
    .option('--fixes', 'enable automatic fixes in a new manifest')
    .addOption(new Option('--feedback <mode>', 'local feedback drafts in this checkout').choices(['off', 'defer']))
    .addOption(new Option('--remove', 'remove managed clients and guidance, or just skill links with --sf-skills').conflicts(['name','access','fixes','feedback','guidance']))
    .option('--dry-run', 'preview changes without writing')
    .option('--yes', 'apply the specified settings without prompting')
    .option('--json', 'print a machine-readable summary')
    .action(async (options: Setup) => {
      try { await setup(options) }
      catch (error) {
        if (!(error instanceof PromptCancelled)) throw error
        note('Cancelled. No changes saved.')
        process.exitCode = 130
      }
    })
}
