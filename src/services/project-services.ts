import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { gitHubToken } from './github.js'
import { defaultLogin, loginNames, loginText, readLogin, setDefaultLogin, usualName, writeLogin } from './logins.js'
import { hide } from './redact.js'

const ServiceSchema = z.strictObject({
  description: z.string().optional(),
  /** What a login holds. Nimba asks for a sensitive value, and never shows it. */
  attributes: z.record(z.string().regex(/^\w+$/), z.strictObject({
    description: z.string().optional(),
    required: z.boolean().default(false),
    sensitive: z.boolean().default(false),
    default: z.string().optional(),
  })).default({}),
})
export type Service = z.infer<typeof ServiceSchema>
export type ServiceLogin = Record<string, string>

/** The services that Nimba's own tasks use. */
export const builtInServices = {
  github: 'The GitHub token that Nimba reads and changes repositories with.',
  marketing_cloud: 'A Marketing Cloud account.',
}

/** The services that a project defines for its own tasks, under `services` in nimba.yml. */
export const ServicesSchema = z.record(z.string().regex(/^[a-z]\w*$/, 'The name of a service holds lowercase letters, digits and _.')
  .refine(name => !Object.hasOwn(builtInServices, name), 'Nimba already has a service with this name.'), ServiceSchema)

/** One service of a project, with the logins that a user or CI gave it. */
export class ProjectService {
  constructor(readonly name: string, readonly definition: Service, private readonly projectDir: string) {}

  /** A login. Without a name, the one that the environment holds, or else the default one in the keychain. */
  async login(name?: string): Promise<ServiceLogin> {
    const environment = this.environment()
    const text = name === undefined ? environment.values().next().value : environment.get(name)
    if (text !== undefined) return this.checked(parse(text, `${this.variable} in the environment`))
    const stored = await readLogin(this.name, name ?? await defaultLogin(this.name, this.projectDir))
    if (!stored) {
      throw new NimbaError('SERVICE_NOT_CONNECTED', `Connect ${this.name}${name ? ` ${name}` : ''} first with: nimba service connect ${this.name}${name ? ` ${name}` : ''}. `
        + `In CI, set ${this.variable} to a JSON object with its attributes.`)
    }
    return this.checked(parse(stored.login, `The keychain entry of ${this.name}`))
  }

  /** The names of the logins, and where each one is. */
  async names(): Promise<{ name: string; source: 'environment' | 'keychain' }[]> {
    const environment = [...this.environment().keys()]
    const stored = (await loginNames(this.name)).filter(name => !environment.includes(name))
    return [...environment.map(name => ({ name, source: 'environment' as const })), ...stored.map(name => ({ name, source: 'keychain' as const }))]
  }

  async connect(name: string, login: ServiceLogin): Promise<void> {
    await writeLogin(this.name, name, loginText(this.checked(login)))
  }

  setDefault(name: string, projectDir?: string): Promise<void> {
    return setDefaultLogin(this.name, name, projectDir)
  }

  /** A login that may be shown. */
  shown(login: ServiceLogin): ServiceLogin {
    return Object.fromEntries(Object.entries(login).map(([name, value]) => [name, this.definition.attributes[name]?.sensitive ? '[hidden]' : value]))
  }

  private get variable() { return `NIMBA_SERVICE_${this.name}` }

  /** NIMBA_SERVICE_<service> holds a login, and NIMBA_SERVICE_<service>__<name> one with a name. */
  private environment(): Map<string, string> {
    const found = new Map<string, string>()
    for (const [variable, value] of Object.entries(process.env)) {
      const [service, name = usualName] = variable.toLowerCase().replace(/^nimba_service_/, '').split('__')
      if (value && /^nimba_service_/i.test(variable) && service === this.name) found.set(name, value)
    }
    return found
  }

  private checked(login: Record<string, unknown>): ServiceLogin {
    const { attributes } = this.definition
    const unknown = Object.keys(login).filter(name => !Object.hasOwn(attributes, name))
    if (unknown.length) throw new NimbaError('INVALID_OPTIONS', `${this.name} has no attribute named ${unknown.join(', ')}. It has: ${Object.keys(attributes).join(', ') || 'none'}.`)
    const complete: ServiceLogin = {}
    for (const [name, { required, default: usual }] of Object.entries(attributes)) {
      const value = login[name] ?? usual
      if (value !== undefined && value !== '') complete[name] = String(value)
      else if (required) throw new NimbaError('INVALID_OPTIONS', `${this.name} needs a value for ${name}.`)
    }
    return complete
  }
}

/** The login of a service, for a task to use. */
export async function serviceLogin(services: z.infer<typeof ServicesSchema>, projectDir: string, service: string, name?: string): Promise<ServiceLogin> {
  if (service === 'github') {
    const token = await gitHubToken(name)
    if (!token) throw new NimbaError('SERVICE_NOT_CONNECTED', 'Connect GitHub first with: nimba service connect github. In CI, set GITHUB_TOKEN.')
    return { token }
  }
  return projectService(services, projectDir, service).login(name)
}

export function projectService(services: z.infer<typeof ServicesSchema>, projectDir: string, name: string): ProjectService {
  const definition = Object.hasOwn(services, name) ? services[name] : undefined
  if (!definition) throw new NimbaError('SERVICE_UNKNOWN', `This project has no service named ${name}. Define it under services in nimba.yml.`)
  return new ProjectService(name, definition, projectDir)
}

/** The text can hold secrets, so an error does not repeat it. */
function parse(text: string, where: string): Record<string, unknown> {
  hide(text)
  try {
    return z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).parse(JSON.parse(text))
  } catch {
    throw new NimbaError('SERVICE_INVALID', `${where} is not a JSON object with a text for each attribute.`)
  }
}
