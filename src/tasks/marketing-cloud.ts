import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { basename, dirname } from 'node:path/posix'
import { setTimeout as pause } from 'node:timers/promises'
import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { XMLParser } from 'fast-xml-parser'
import JSZip from 'jszip'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { pairsOption, toPairs, type Pairs } from '../options.js'
import { MarketingCloud } from '../services/marketing-cloud.js'
import type { NimbaContext } from './task.js'

abstract class MarketingCloudTask<Options> extends BaseTask<Options> {
  declare protected ctx: NimbaContext
  get taskName() { return this.constructor.name }
}

export class MarketingCloudUserInfo extends MarketingCloudTask<object> {
  static override description = 'Show the Marketing Cloud user that Nimba signs in as, and its organization.'
  static override outputs = { user: { type: 'object' as const }, organization: { type: 'object' as const } }

  async execute(): Promise<TaskResult> {
    const { rest: _rest, application: _application, permissions: _permissions, ...info } = await (await MarketingCloud.connect()).userInfo()
    this.logger.info(JSON.stringify(info, null, 2))
    return { success: true, data: info }
  }
}

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)
/** An element, or nothing when the value is not set. */
const element = (name: string, value: unknown) => value === undefined || value === '' ? '' : `<${name}>${escape(value)}</${name}>`
const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false })
/** The text of every element with this name, at any depth. */
function textsNamed(node: unknown, name: string): string[] {
  if (typeof node !== 'object' || node === null) return []
  return Object.entries(node).flatMap(([key, value]) => key === name ? [value].flat().map(String) : textsNamed(value, name))
}

/** Make a change through the SOAP API. The answer repeats the request, which can hold a password, so an error shows only its message. */
async function change(action: 'Create' | 'Configure', body: string): Promise<void> {
  const account = await MarketingCloud.connect()
  const envelope = '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">'
    + `<s:Header><a:Action s:mustUnderstand="1">${action}</a:Action><a:To s:mustUnderstand="1">${escape(account.soapUrl)}</a:To><fueloauth>${escape(await account.accessToken())}</fueloauth></s:Header>`
    + `<s:Body xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${body}</s:Body></s:Envelope>`
  const response = await account.request(account.soapUrl, { method: 'POST', headers: { 'content-type': 'text/xml; charset=utf-8' }, body: envelope })
  const answer: unknown = parser.parse(await response.text())
  const codes = textsNamed(answer, 'StatusCode')
  if (response.ok && codes.length && codes.every(code => code === 'OK')) return
  const reasons = [...textsNamed(answer, 'StatusMessage'), ...textsNamed(answer, 'faultstring')]
  throw new NimbaError('MARKETING_CLOUD_FAILED', `Marketing Cloud did not make the change (HTTP ${response.status}). ${reasons.join(' ')}`.trim())
}

const api = 'xmlns="http://exacttarget.com/wsdl/partnerAPI"'
const done = { success: { type: 'boolean' as const } }

export class CreateSubscriberAttribute extends MarketingCloudTask<{ attribute_name: string }> {
  static override description = 'Create a text attribute for Marketing Cloud subscribers.'
  static override optionsSchema: OptionSpecs = { attribute_name: { type: 'string', required: true, minLength: 1, description: 'The name of the attribute.' } }
  static override outputs = done

  async execute(): Promise<TaskResult> {
    const { attribute_name } = this.options
    await change('Configure', `<ConfigureRequestMsg ${api}><Options></Options><Action>Create</Action><Configurations><Configuration xsi:type="PropertyDefinition">`
      + `<PartnerKey xsi:nil="true"></PartnerKey><ObjectID xsi:nil="true"></ObjectID>${element('Name', attribute_name)}<PropertyType>string</PropertyType>`
      + '</Configuration></Configurations></ConfigureRequestMsg>')
    this.logger.info(`Created the subscriber attribute ${attribute_name}.`)
    return { success: true, data: { success: true } }
  }
}

/** Marketing Cloud's IDs are numbers, which YAML may hold as text. */
const id = (description: string, required = false) => ({ type: ['string', 'integer'] as ('string' | 'integer')[], required, description })
const text = (description: string, required = false) => ({ type: 'string' as const, required, description })
type User = { external_key?: string; user_name?: string; user_email: string; user_password: string }
const userOptions: OptionSpecs = {
  external_key: text('The external key of the user.'),
  user_name: text('The full name of the user.'),
  user_email: text('The email address of the user.', true),
  user_password: text('The password of the user. Take it from the environment, not from nimba.yml.', true),
}

export class CreateMarketingCloudUser extends MarketingCloudTask<User & { parent_bu_mid: string | number; default_bu_mid: string | number; user_username: string; role_id?: string | number; activate_if_existing?: boolean }> {
  static override description = 'Create a Marketing Cloud user that can use the API.'
  static override optionsSchema: OptionSpecs = {
    parent_bu_mid: id('The MID of the parent business unit.', true),
    default_bu_mid: id('The MID of the business unit where the user starts. It can be the parent.', true),
    ...userOptions,
    user_username: text('The name that the user signs in with.', true),
    role_id: id('The ID of a role to give the user.'),
    activate_if_existing: { type: 'boolean', default: false, description: 'Activate the user if it exists and is inactive.' },
  }
  static override outputs = done

  async execute(): Promise<TaskResult> {
    const { parent_bu_mid, default_bu_mid, external_key, user_name, user_email, user_password, user_username, role_id, activate_if_existing } = this.options
    await change('Create', `<CreateRequest ${api}><Objects xsi:type="AccountUser"><ObjectID xsi:nil="true"></ObjectID><Client>${element('ID', parent_bu_mid)}</Client>`
      + element('DefaultBusinessUnit', default_bu_mid) + element('CustomerKey', external_key) + element('Name', user_name)
      + element('Email', user_email) + element('NotificationEmailAddress', user_email) + element('Password', user_password) + element('UserID', user_username)
      + `<IsAPIUser>true</IsAPIUser>${activate_if_existing ? '<ActiveFlag>true</ActiveFlag>' : ''}<IsLocked>false</IsLocked>${role(role_id)}</Objects></CreateRequest>`)
    this.logger.info(`Created the user ${user_username}.`)
    return { success: true, data: { success: true } }
  }
}

export class UpdateMarketingCloudUserRole extends MarketingCloudTask<User & { account_mid: string | number; role_id: string | number }> {
  static override description = 'Give a Marketing Cloud user a role.'
  static override optionsSchema: OptionSpecs = {
    account_mid: id('The MID of the account.', true), ...userOptions, role_id: id('The ID of the role.', true),
  }
  static override outputs = done

  async execute(): Promise<TaskResult> {
    const { account_mid, external_key, user_name, user_email, user_password, role_id } = this.options
    // Marketing Cloud takes the action from the request in the body. The header says Create, as in CumulusCI.
    await change('Create', `<UpdateRequest ${api}><Objects xsi:type="AccountUser"><ObjectID xsi:nil="true"></ObjectID><Client>${element('ID', account_mid)}</Client>`
      + `${element('CustomerKey', external_key)}<IsAPIUser>true</IsAPIUser>${element('Name', user_name)}${element('Email', user_email)}${element('Password', user_password)}${role(role_id)}</Objects></UpdateRequest>`)
    this.logger.info(`Gave ${user_name ?? user_email} the role ${role_id}.`)
    return { success: true, data: { success: true } }
  }
}

const role = (roleId: string | number | undefined) => roleId === undefined || roleId === '' ? '' : `<UserPermissions>${element('ID', roleId)}</UserPermissions>`

type Entities = Record<string, Record<string, object>>
type Payload = { name: string; input: { key: string; value?: unknown }[]; entities: Entities; [field: string]: unknown }
const Started = z.object({ id: z.string() })
const Validation = z.looseObject({
  status: z.string(),
  entities: z.record(z.string(), z.record(z.string(), z.looseObject({ actions: z.record(z.string(), z.looseObject({ available: z.boolean().optional() })).nullish() })).nullish()).nullish(),
})
const Deployment = z.looseObject({
  status: z.string(),
  entities: z.record(z.string(), z.record(z.string(), z.looseObject({ status: z.string(), issues: z.unknown() })).nullish()).nullish(),
})
const isRunning = ({ status }: { status: string }) => ['NOT_STARTED', 'IN_PROGRESS'].includes(status)

type DeployOptions = { package_zip_file: string; custom_inputs?: Pairs; name?: string; endpoint?: string }

export class DeployMarketingCloudPackage extends MarketingCloudTask<DeployOptions> {
  static override description = 'Deploy a package file to Marketing Cloud with its Package Manager.'
  static override optionsSchema: OptionSpecs = {
    package_zip_file: text('The package file, a .zip.', true),
    custom_inputs: pairsOption('Values for the inputs of the package, such as "companyName:Acme,companyWebsite:https://example.com".'),
    name: text('The name of the deployment. Defaults to a random one.'),
    endpoint: text('The address of the Package Manager API. Defaults to the one for the stack of the account.'),
  }

  async execute(): Promise<TaskResult> {
    const { package_zip_file, custom_inputs, name = randomUUID() } = this.options
    const payload = await readPackage(resolve(this.ctx.projectDir, package_zip_file), name, toPairs(custom_inputs))
    const account = await MarketingCloud.connect()
    const endpoint = this.options.endpoint ?? `https://spf.${(await account.userInfo()).organization.stack_key}.marketingcloudapps.com/api`
    const send = async <T>(schema: z.ZodType<T>, path: string, body?: Payload): Promise<T> => {
      const response = await account.request(`${endpoint}/${path}`, {
        ...body && { method: 'POST', body: JSON.stringify(body) },
        headers: { 'content-type': 'application/json', 'SFMC-TSSD': account.subdomain, ...path.startsWith('validate') && { 'x-mcpm-job-id': name } },
      })
      const answer = schema.safeParse(await response.json().catch(() => undefined))
      if (!response.ok && !(answer.success && !body)) throw new NimbaError('MARKETING_CLOUD_FAILED', `Marketing Cloud answered ${path} with HTTP ${response.status}.`)
      if (!answer.success) throw new NimbaError('MARKETING_CLOUD_FAILED', `Nimba cannot read the answer of Marketing Cloud to ${path}.`)
      return answer.data
    }

    const { id: validation } = await send(Started, 'validate', payload)
    this.logger.info(`Validation ${validation} started.`)
    const { entities: checked } = await this.validated(() => send(Validation, `validate/${validation}`), validation)
    for (const [type, entities] of Object.entries(payload.entities)) {
      for (const [entity, content] of Object.entries(entities)) {
        entities[entity] = { ...content, action: Object.values(checked?.[type]?.[entity]?.actions ?? {}).find(({ available }) => available) }
      }
    }

    const { id: deployment } = await send(Started, 'deployments', payload)
    this.logger.info(`Deployment ${deployment} started.`)
    const result = await this.settled(() => send(Deployment, `deployments/${deployment}`)).catch((error: unknown) => {
      if (this.ctx.signal?.aborted) throw error
      throw new NimbaError('MARKETING_CLOUD_UNKNOWN', `Deployment ${deployment} started, but its result is unknown. ${error instanceof Error ? error.message : error}`, { cause: error })
    })
    const failures = Object.entries(result.entities ?? {}).flatMap(([type, entities]) => Object.entries(entities ?? {})
      .filter(([, { status }]) => !['SUCCESS', 'REUSED'].includes(status))
      .map(([entity, { status, issues }]) => `${type}/${entity}: ${status}. ${JSON.stringify(issues ?? [])}`))
    if (result.status !== 'DONE' || failures.length) {
      throw new NimbaError('DEPLOY_FAILED', [`Deployment ${deployment} ended as ${result.status}. Other parts of the package may be in Marketing Cloud.`, ...failures].join('\n'))
    }
    this.logger.info(`Deployment ${deployment} is complete.`)
    return { success: true }
  }

  /** Marketing Cloud can ask a server that does not know the validation, so only many such answers in a row mean that it is gone. */
  private async validated(read: () => Promise<z.infer<typeof Validation>>, id: string) {
    let missing = 0
    const answer = await this.settled(async () => {
      const found = await read()
      if (found.status !== 'NOT_FOUND') missing = 0
      else if (++missing > 10) throw new NimbaError('MARKETING_CLOUD_FAILED', `Marketing Cloud does not know its validation ${id}.`)
      else return { ...found, status: 'IN_PROGRESS' }
      return found
    })
    // The package has not been deployed, so an entity without an action is not a failure here.
    this.logger.info(`Validation ${id} ended as ${answer.status}.`)
    return answer
  }

  /** Marketing Cloud wants two seconds between the questions. */
  private async settled<T extends { status: string }>(read: () => Promise<T>): Promise<T> {
    for (;;) {
      const answer = await read()
      if (!isRunning(answer)) return answer
      await pause(2000, undefined, { signal: this.ctx.signal })
    }
  }
}

async function readPackage(file: string, name: string, inputs: Record<string, unknown>): Promise<Payload> {
  const zip = await readFile(file).then(bytes => JSZip.loadAsync(bytes)).catch((error: unknown) => {
    throw new NimbaError('PACKAGE_INVALID', `Cannot read ${file} as a zip file.`, { cause: error })
  })
  const json = async (path: string) => {
    const found = zip.file(path)
    if (!found) throw new NimbaError('PACKAGE_INVALID', `The package has no file ${path}.`)
    try {
      return JSON.parse(await found.async('text'))
    } catch (error) {
      throw new NimbaError('PACKAGE_INVALID', `The file ${path} in the package is not JSON.`, { cause: error })
    }
  }
  const { modelVersion = '1' } = await json('info.json')
  const input: Payload['input'] = await json('input.json')
  for (const [key, value] of Object.entries(inputs)) {
    const found = input.find(entry => entry.key === key)
    if (!found) throw new NimbaError('INVALID_OPTIONS', `The package has no input ${key}.`)
    found.value = value
  }
  const entities: Entities = {}
  for (const path of Object.keys(zip.files).filter(path => /^entities\/.*\.json$/.test(path)).sort()) {
    (entities[basename(dirname(path))] ??= {})[basename(path, '.json')] = await json(path)
  }
  return {
    namespace: { category: '', prepend: '', append: '', timestamp: true }, config: { preserveCategories: true },
    name, modelVersion, references: await json('references.json'), input, entities,
  }
}
