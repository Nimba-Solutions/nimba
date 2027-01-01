import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Command } from 'commander'
import { NimbaError } from '../errors.js'
import { Project } from '../project.js'
import { connectGitHub, gitHubToken } from '../services/github.js'
import { defaultLogin, loginNames, needLogin, removeLogin, renameLogin, setDefaultLogin, usualName } from '../services/logins.js'
import { marketingCloudApp, signIn } from '../services/marketing-cloud.js'
import { builtInServices, projectService, type ProjectService, type Service, type ServiceLogin } from '../services/project-services.js'
import { openBrowser } from './browser.js'
import { assign, type Typed } from './options.js'
import { ask, heading, note, print, printJson, readSecretText, success, table } from './terminal.js'

type AppOptions = { clientId?: string; authUri?: string; tokenUri?: string; callbackUrl?: string }
type ConnectOptions = AppOptions & { option?: Typed; default?: boolean; project?: boolean }
type Entry = { service: string; name?: string; isDefault?: boolean; source?: string; description?: string }

export function serviceCommands(program: Command) {
  const service = program.command('service')
    .description('Manage service logins in the system keychain.')

  service.command('list').description('List the services and their logins.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const entries = await listLogins()
      if (json) return printJson(entries)
      heading('Services')
      table(entries.map(({ service, name, isDefault, source }) => [
        service, name ? [name, source?.replace(/^the /, ''), isDefault && 'default'].filter(Boolean).join(' · ') : 'not connected',
      ]))
    })

  service.command('info <service> [name]').description('Show a named or default login without secrets.')
    .option('--json', 'print JSON')
    .action(async (name: string, login: string | undefined, { json }: { json?: boolean }) => {
      const shown = await showLogin(name, login)
      if (json) return printJson(shown)
      heading(`Service  /  ${name}`)
      table(Object.entries(shown))
    })

  service.command('connect <service> [name]')
    .description('Add or replace a login. Enter secrets at the prompt or pipe them in.')
    .option('-o, --option <name=value>', 'an attribute of a service that nimba.yml defines, if it is not secret; repeat for more', assign)
    .option('--default', 'use it when a task names no login')
    .option('--project', 'use it when a task of this project names no login')
    .option('--client-id <id>', 'Marketing Cloud: the client ID of the installed package')
    .option('--auth-uri <url>', 'Marketing Cloud: where users sign in, such as https://<subdomain>.auth.marketingcloudapis.com/v2/authorize')
    .option('--token-uri <url>', 'Marketing Cloud: where Nimba gets tokens, such as https://<subdomain>.auth.marketingcloudapis.com/v2/token')
    .option('--callback-url <url>', 'Marketing Cloud: the redirect URL of the installed package')
    .action(async (name: string, login: string = usualName, { option, default: isDefault, project, ...app }: ConnectOptions) => {
      if (name !== 'marketing_cloud' && Object.keys(app).length) throw new NimbaError('INVALID_OPTIONS', 'These options are for marketing_cloud only.')
      if (option && Object.hasOwn(builtInServices, name)) throw new NimbaError('INVALID_OPTIONS', `${name} takes no --option.`)
      if (name === 'github') await connectGitHub(await readSecretText('GitHub token'), login)
      else if (name === 'marketing_cloud') await connectMarketingCloud(app, login)
      else await connectProjectService(await ownService(name), login, option)
      if (isDefault) await setDefaultLogin(name, login)
      if (project) await setDefaultLogin(name, login, process.cwd())
      success(`Connected ${name} · ${login}${isDefault ? ' · default' : ''}${project ? ' · project default' : ''}`)
    })

  service.command('default <service> [name]').description('Show or set the default login.')
    .option('--project', 'choose it for this project only')
    .action(async (name: string, login: string | undefined, { project }: { project?: boolean }) => {
      await known(name)
      if (login !== undefined) {
        await setDefaultLogin(name, login, project ? process.cwd() : undefined)
        return success(`Set ${project ? 'project ' : ''}default for ${name} · ${login}`)
      }
      const chosen = await defaultLogin(name)
      if (chosen === undefined) throw notConnected(name)
      print(chosen)
    })

  service.command('rename <service> <name> <new-name>').description('Rename a login.')
    .action(async (name: string, from: string, to: string) => {
      await known(name)
      await renameLogin(name, from, to)
      success(`Renamed ${name} login · ${from} → ${to}`)
    })

  service.command('remove <service> [name]').description('Delete a stored login. Without a name, deletes the only one.')
    .action(async (name: string, login?: string) => {
      const names = await loginNames(name)
      if (login === undefined && names.length > 1) throw new NimbaError('INVALID_OPTIONS', `${name} has several logins. Name one of: ${names.join(', ')}.`)
      const removed = login ?? names[0] ?? usualName
      await removeLogin(name, removed)
      success(`Removed ${name} login · ${removed}`)
    })
}

const inProject = () => existsSync(join(process.cwd(), 'nimba.yml'))
const ownServices = async (): Promise<Record<string, Service>> => inProject() ? (await Project.load()).config.services : {}
const ownService = async (name: string): Promise<ProjectService> => projectService(await ownServices(), process.cwd(), name)
const notConnected = (name: string) => new NimbaError('SERVICE_NOT_CONNECTED', `${name} is not connected. Connect it with: nimba service connect ${name}`)

async function known(name: string): Promise<void> {
  if (!Object.hasOwn(builtInServices, name)) await ownService(name)
}

async function listLogins(): Promise<Entry[]> {
  const own = await ownServices()
  const entries: Entry[] = []
  for (const [service, description] of [...Object.entries(builtInServices), ...Object.entries(own).map(([name, { description }]) => [name, description] as const)]) {
    const logins = Object.hasOwn(own, service) ? await projectService(own, process.cwd(), service).names()
      : [...service === 'github' && process.env.GITHUB_TOKEN ? [{ name: 'GITHUB_TOKEN', source: 'environment' }] : [], ...(await loginNames(service)).map(name => ({ name, source: 'keychain' }))]
    // A login in the environment comes before the default one in the keychain.
    const chosen = logins.find(({ source }) => source === 'environment')?.name ?? await defaultLogin(service)
    if (!logins.length) entries.push({ service, description })
    for (const { name, source } of logins) entries.push({ service, name, source: `the ${source}`, isDefault: name === chosen, description })
  }
  return entries
}

async function showLogin(service: string, name?: string): Promise<Record<string, string>> {
  await known(service)
  if (service === 'github') {
    if (name !== undefined) await needLogin(service, name)
    if (!await gitHubToken(name)) throw notConnected(service)
    return { name: name ?? (process.env.GITHUB_TOKEN ? 'GITHUB_TOKEN' : (await defaultLogin(service))!), token: '[hidden]' }
  }
  if (service === 'marketing_cloud') {
    if (name !== undefined) await needLogin(service, name)
    const login = await marketingCloudApp(name)
    if (!login) throw notConnected(service)
    return { name: login.name, ...login.app, client_secret: '[hidden]' }
  }
  const own = await ownService(service)
  return own.shown(await own.login(name))
}

/** Ask for what the options leave out. A secret never comes from an option, because other users of the computer can see those. */
async function connectProjectService(service: ProjectService, name: string, options: Typed = {}) {
  const attributes = Object.entries(service.definition.attributes)
  const exposed = attributes.filter(([attribute, { sensitive }]) => sensitive && attribute in options).map(([attribute]) => attribute)
  if (exposed.length) throw new NimbaError('INVALID_OPTIONS', `${exposed.join(', ')} is secret, so do not put it on the command line. Nimba asks for it, or reads it from a pipe.`)
  const login: ServiceLogin = { ...options }
  const secrets = attributes.filter(([, { sensitive }]) => sensitive).map(([attribute]) => attribute)
  if (!process.stdin.isTTY) {
    if (secrets.length) Object.assign(login, pipedSecrets(secrets, (await text(process.stdin)).trim()))
  } else {
    for (const [attribute, { description, required, sensitive, default: usual }] of attributes) {
      if (attribute in login) continue
      const question = [attribute, description && `(${description})`, usual !== undefined && !sensitive ? `[${usual}]` : !required && '[none]'].filter(Boolean).join(' ')
      login[attribute] = sensitive ? await readSecretText(question) : await ask(`${question}: `)
    }
  }
  await service.connect(name, login)
}

/** One secret is the whole text. Several are a JSON object. */
function pipedSecrets(names: string[], piped: string): ServiceLogin {
  if (names.length === 1) return { [names[0]!]: piped }
  try {
    const values = JSON.parse(piped) as ServiceLogin
    return Object.fromEntries(names.filter(name => name in values).map(name => [name, values[name]!]))
  } catch {
    throw new NimbaError('INVALID_OPTIONS', `This service has several secrets, so pipe in a JSON object with: ${names.join(', ')}.`)
  }
}

async function connectMarketingCloud({ clientId, authUri, tokenUri, callbackUrl }: AppOptions, name: string) {
  if (!clientId || !authUri || !tokenUri || !callbackUrl) throw new NimbaError('INVALID_OPTIONS', 'Give --client-id, --auth-uri, --token-uri and --callback-url.')
  if (!process.stdin.isTTY) throw new NimbaError('INVALID_OPTIONS', 'Connect Marketing Cloud in a terminal, because someone has to sign in.')
  const { address, finish } = signIn({
    client_id: clientId, client_secret: await readSecretText('Client secret'), auth_uri: authUri, token_uri: tokenUri, callback_url: callbackUrl,
  }, name)
  note(`Sign in to Marketing Cloud in the browser. If it does not open, go to ${address}`)
  await openBrowser(address).catch(() => undefined)
  note(`Copy the redirect URL starting with ${callbackUrl}, even if the page fails to load.`)
  await finish(await readSecretText('That address'))
}
