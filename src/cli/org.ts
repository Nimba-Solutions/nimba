import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { InvalidArgumentError, Option, type Command } from 'commander'
import { NimbaError } from '../errors.js'
import { scratchReleases, type NamedScratch } from '../orgs/definitions.js'
import { logInInBrowser } from '../orgs/login.js'
import type { OrgEntry } from '../orgs/project-orgs.js'
import { invoke } from '../daemon/client.js'
import type { OrgDetails } from '../daemon/org-actions.js'
import { DaemonOrgs, Project } from '../daemon/sdk.js'
import { openBrowser } from './browser.js'
import { orgUsername, scriptResult, showOrgRun } from './org-output.js'
import { runCommand, type OutputFlags } from './run-output.js'
import { openShell } from './shell.js'
import { heading, note, print, printJson, runOptions, success, table } from './terminal.js'

type ConnectOptions = { org?: string; sandbox?: boolean; loginUrl?: string; default?: boolean; globalOrg?: boolean }

export function orgCommands(program: Command) {
  const org = program.command('org').description('Manage scratch orgs and connected orgs.')
  org.commandsGroup('Inspect orgs')

  org.command('list').description('List project and global orgs.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const entries = (await openOrgs()).orgs.list()
      if (json) return printJson(entries)
      if (!entries.length) return print('No orgs configured.')
      heading(`Orgs  ·  ${entries.length}`)
      table(entries.map(entry => [entry.name, summary(entry)]))
    })

  org.command('info [name]').description('Show the named or default org.')
    .option('--json', 'print JSON')
    .action(async (name: string | undefined, { json }: { json?: boolean }) => {
      const { orgs } = await openOrgs()
      const entry = await orgs.info(name ?? defaultOrg(orgs.default))
      const details = entry.state === 'created' || entry.state === 'connected'
        ? await invoke<OrgDetails>(process.cwd(), { kind: 'details', username: entry.username! }) : undefined
      if (json) return printJson({ ...entry, ...details })
      heading(`Org  /  ${entry.name}`)
      const rows: [string, (string | null)?][] = [['State', summary(entry)]]
      if (entry.username) rows.push(['Username', entry.username])
      if (entry.config && entry.config !== entry.name) rows.push(['Definition', entry.config])
      if (entry.days) rows.push(['Duration', `${entry.days} ${entry.days === 1 ? 'day' : 'days'}`])
      if (details) rows.push(['Kind', details.kind], ['Org ID', details.orgId], ['Address', details.instanceUrl], ['API version', details.apiVersion], ['Namespace', details.namespace ?? 'none'])
      table(rows)
    })

  org.commandsGroup('Scratch orgs')
  runCommand(org.command('create <name>')).description('Create a scratch org from a project definition.')
    .action(async (name: string, flags: OutputFlags) => {
      const project = await Project.load()
      const { expires } = await showOrgRun(project, `org create ${name}`, flags, run => project.orgs.create(name, run))
      scriptResult(flags, `Created ${name}. It expires on ${expires}.`)
    })

  org.command('scratch <config> <name>').description('Name a scratch org for creation on first use.')
    .option('--default', 'set as project default')
    .option('--devhub <name>', 'Dev Hub alias or username')
    .option('--days <number>', 'scratch org lifetime in days (1–30)', days)
    .addOption(new Option('--release <release>', 'override the Dev Hub release').choices(scratchReleases))
    .action(async (config: string, name: string, { default: isDefault, devhub: hub, ...changes }: Pick<NamedScratch, 'days' | 'release'> & { default?: boolean; devhub?: string }) => {
      const { orgs } = await Project.load()
      await orgs.scratch(name, { config, ...changes, ...hub && { hub } })
      if (isDefault) await orgs.setDefault(name)
      success(`Configured ${name}${isDefault ? ' · default' : ''}`)
    })

  runCommand(org.command('delete <name>')).description('Delete a project scratch org and keep its name.')
    .action(async (name: string, flags: OutputFlags) => {
      const project = await Project.load()
      await showOrgRun(project, `org delete ${name}`, flags, run => project.orgs.delete(name, run))
      scriptResult(flags, `Deleted ${name}.`)
    })

  org.command('remove <name>').helpGroup('Connections and defaults').description('Forget a name and delete its scratch org, if any. Other orgs stay signed in.')
    .option('--global-org', 'remove the name from all projects')
    .action(async (name: string, { globalOrg }: { globalOrg?: boolean }) => {
      const { orgs } = await openOrgs()
      await orgs.remove(name, { ...runOptions(undefined), ...globalOrg && { global: true } })
      success(`Removed ${name}.`)
    })

  runCommand(org.command('prune')).description('Forget expired scratch orgs.')
    .option('--include-active', 'also delete active scratch orgs')
    .action(async ({ includeActive, ...flags }: OutputFlags & { includeActive?: boolean }) => {
      const project = await Project.load()
      await showOrgRun(project, 'org prune', flags, async run => {
        const { removed, failed } = await project.orgs.prune({ ...run, includeActive })
        const summary = removed.length ? `Removed ${removed.join(', ')}.` : 'Nothing to remove.'
        if (removed.length || !failed.length) {
          if (flags.json) run.logger?.info(summary)
          else if (!flags.quiet) (process.stdout.isTTY ? success : print)(summary)
        }
        for (const { name, reason } of failed) run.logger?.error(`${name} · ${reason}`)
        if (failed.length) throw new NimbaError('ORG_NOT_DELETED', `Could not delete ${failed.map(({ name }) => name).join(', ')}.`)
      })
    })

  org.commandsGroup('Connections and defaults')
  org.command('default [name]').description('Show or set the default org for this project.')
    .option('--unset', 'have no default org')
    .action(async (name: string | undefined, { unset }: { unset?: boolean }) => {
      const { orgs } = await Project.load()
      if (name && unset) throw new Error('Give a name or --unset, not both.')
      if (!name && !unset) return print(defaultOrg(orgs.default))
      await orgs.setDefault(name)
      success(name ? `Default org · ${name}` : 'Cleared the default org.')
    })

  org.command('connect <name>')
    .description('Name an existing Salesforce CLI login or sign in through the browser.')
    .addOption(new Option('--org <name>', 'alias or username of an org that the Salesforce CLI has authorized').conflicts(['sandbox', 'loginUrl']))
    .addOption(new Option('--sandbox', 'log in to a sandbox, at https://test.salesforce.com').conflicts('loginUrl'))
    .option('--login-url <url>', 'where to log in, such as the My Domain address of the org (default: https://login.salesforce.com)')
    .option('--default', 'set as project default')
    .option('--global-org', 'share the name across projects')
    .action(async (name: string, { org: known, sandbox, loginUrl: address, default: isDefault, globalOrg }: ConnectOptions) => {
      const { orgs, project } = await openOrgs()
      if (isDefault && !project) throw new NimbaError('PROJECT_REQUIRED', 'Run in a folder with nimba.yml or omit --default.')
      const { signal } = runOptions(undefined)
      const logIn = () => {
        note('Log in to the org in the browser.')
        return logInInBrowser(address ?? `https://${sandbox ? 'test' : 'login'}.salesforce.com`, signal)
      }
      await orgs.connect(name, known ?? logIn, { ...globalOrg && { global: true } })
      if (isDefault) await orgs.setDefault(name)
      success(`Connected ${name}${isDefault ? ' · default' : ''}`)
    })

  org.commandsGroup('Open an org')
  org.command('browser [name]').description('Open the named or default org in a browser.')
    .option('-p, --path <path>', 'the page to open, such as lightning/setup/SetupOneHome/home')
    .option('-r, --url-only', 'print the login URL instead; anyone who has it can log in once')
    .action(async (name: string | undefined, { path, urlOnly }: { path?: string; urlOnly?: boolean }) => {
      const { orgs, project } = await openOrgs()
      const username = await orgUsername(project, orgs, name ?? defaultOrg(orgs.default))
      const url = await invoke<string>(process.cwd(), { kind: 'browser', username, path })
      if (urlOnly) print(url)
      else await openBrowser(url)
    })

  org.command('shell [name]').description('Open a Node.js shell connected to the named or default org.')
    .option('--script <file>', 'run a JavaScript or TypeScript file instead')
    .addOption(new Option('--eval <code>', 'run this JavaScript instead').conflicts('script'))
    .action(async (name: string | undefined, { script, eval: code }: { script?: string; eval?: string }) => {
      const { orgs, project } = await openOrgs()
      await openShell(name ?? defaultOrg(orgs.default), { orgs, project, script, code })
    })
  org.commandsGroup('Help').helpCommand(true)
}

/** The orgs of the project in this folder, or outside a project, only those that every project can use. */
async function openOrgs(): Promise<{ orgs: DaemonOrgs; project?: Project }> {
  if (!existsSync(join(process.cwd(), 'nimba.yml'))) return { orgs: new DaemonOrgs() }
  const project = await Project.load()
  return { orgs: project.orgs, project }
}

function defaultOrg(name: string | undefined): string {
  if (!name) throw new NimbaError('ORG_REQUIRED', 'Specify an org or set one with nimba org default <name>.')
  return name
}

function days(text: string): number {
  if (!/^\d+$/.test(text)) throw new InvalidArgumentError('It is not a whole number.')
  return Number(text)
}

const summary = ({ state, expires, isDefault, isGlobal }: OrgEntry) =>
  [state, state === 'created' && `expires ${expires?.slice(0, 10)}`, isDefault && 'default', isGlobal && 'global'].filter(Boolean).join(' · ')
