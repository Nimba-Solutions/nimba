import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { JsonFile } from '../json-file.js'
import { deleteSecret, readSecret, writeSecret } from './keychain.js'

/** The name of a login when the user gives none. */
export const usualName = 'default'
/** The keychain entries that these services had before a service could have more than one login. */
const firstEntries: Record<string, string> = { github: 'github', marketing_cloud: 'marketing-cloud' }
const entryOf = (service: string, name: string) => name === usualName && firstEntries[service] || `services/${service}/${name}`

const Names = z.record(z.string(), z.string())
/** Which logins exist, without the logins. A service that is not under `names` has at most one, with the usual name. */
const Index = z.strictObject({
  names: z.record(z.string(), z.array(z.string())).default({}),
  defaults: Names.default({}),
  /** By project folder, what the project uses instead. */
  projects: z.record(z.string(), Names).default({}),
})
const index = () => new JsonFile(join(homedir(), '.nimba', 'services.json'), Index)

/** The names of the logins of a service, oldest first. */
export async function loginNames(service: string): Promise<string[]> {
  return index().read().names[service] ?? (await readSecret(entryOf(service, usualName)) === undefined ? [] : [usualName])
}

/** The login that a run in `projectDir` uses: the project's choice, or else the user's, or else the oldest. */
export async function defaultLogin(service: string, projectDir = process.cwd()): Promise<string | undefined> {
  const { defaults, projects } = index().read()
  return projects[folder(projectDir)]?.[service] ?? defaults[service] ?? (await loginNames(service))[0]
}

/** A login as it is in the keychain. Without a name, the default one. */
export async function readLogin(service: string, name?: string): Promise<{ name: string; login: string } | undefined> {
  const chosen = name ?? await defaultLogin(service)
  const login = chosen === undefined ? undefined : await readSecret(entryOf(service, chosen))
  return login === undefined ? undefined : { name: chosen!, login }
}

/** Keep a login, in place of one with the same name. */
export async function writeLogin(service: string, name: string, login: string): Promise<void> {
  checkName(name)
  const names = await loginNames(service)
  await writeSecret(entryOf(service, name), login)
  if (names.includes(name) || names.length === 0 && name === usualName) return
  await index().update(content => { content.names[service] = [...names, name] })
}

export async function removeLogin(service: string, name: string): Promise<void> {
  await needLogin(service, name)
  await changeNames(service, name, undefined)
  await deleteSecret(entryOf(service, name))
}

export async function renameLogin(service: string, from: string, to: string): Promise<void> {
  await needLogin(service, from)
  checkName(to)
  if ((await loginNames(service)).includes(to)) throw new NimbaError('LOGIN_EXISTS', `${service} already has a login named ${to}.`)
  await writeSecret(entryOf(service, to), (await readLogin(service, from))!.login)
  await changeNames(service, from, to)
  await deleteSecret(entryOf(service, from))
}

/** Choose the default login of a service, for one project or for every project that has made no choice. */
export async function setDefaultLogin(service: string, name: string, projectDir?: string): Promise<void> {
  await needLogin(service, name)
  await index().update(({ defaults, projects }) => {
    if (projectDir === undefined) defaults[service] = name
    else (projects[folder(projectDir)] ??= {})[service] = name
  })
}

export async function needLogin(service: string, name: string): Promise<void> {
  const names = await loginNames(service)
  if (!names.includes(name)) throw new NimbaError('LOGIN_UNKNOWN', `${service} has no login named ${name}. ${names.length ? `It has: ${names.join(', ')}.` : `Connect one with: nimba service connect ${service}`}`)
}

/** Take a name out of the list, or put another one in its place there and in the defaults. */
function changeNames(service: string, from: string, to: string | undefined): Promise<void> {
  return index().update(({ names, defaults, projects }) => {
    const left = (names[service] ?? [from]).flatMap(name => name !== from ? [name] : to ?? [])
    if (left.length) names[service] = left
    else delete names[service]
    for (const chosen of [defaults, ...Object.values(projects)]) {
      if (chosen[service] !== from) continue
      if (to === undefined) delete chosen[service]
      else chosen[service] = to
    }
  })
}

function checkName(name: string): void {
  if (!/^\w[\w-]*$/.test(name)) throw new NimbaError('INVALID_OPTIONS', 'The name of a login holds letters, digits, _ and -.')
}

const folder = (projectDir: string) => realpathSync.native(projectDir)

/** JSON with only the characters that every keychain keeps. */
export const loginText = (login: object) => JSON.stringify(login).replace(/[^\x21-\x7e]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
