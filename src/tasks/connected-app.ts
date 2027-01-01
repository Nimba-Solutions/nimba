import { randomInt } from 'node:crypto'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { deployFiles } from '../metadata/deploy-files.js'
import { writeManifest, writeXml } from '../metadata/xml.js'
import { readSecret, writeSecret } from '../services/keychain.js'
import { OrgTask } from './task.js'

type Options = { label: string; email: string; username?: string; connect?: boolean; overwrite?: boolean }

export class CreateConnectedApp extends OrgTask<Options> {
  static override description = 'Create a connected app in the org, for a program on this computer to log in with.'
  static override optionsSchema: OptionSpecs = {
    label: { type: 'string', required: true, pattern: '^\\w+$', description: 'The name of the app, in letters, digits and underscores.' },
    email: { type: 'string', required: true, minLength: 3, description: 'The email address that Salesforce shows as the contact for the app.' },
    username: { type: 'string', description: 'The name or the username of the org that --org names. Any other org is refused, because a task changes only the org of its run.' },
    connect: { type: 'boolean', default: false, description: 'Keep the client ID and secret in the keychain of this computer, as nimba/connected_app/<label>. Otherwise, only Salesforce Setup shows them.' },
    overwrite: { type: 'boolean', default: false, description: 'Replace what the keychain has for an app with this name.' },
  }
  static override outputs = { client_id: { type: 'string' as const, description: 'The client ID of the app.' } }

  async execute(): Promise<TaskResult> {
    const { label, email, username, connect, overwrite } = this.options
    if (username && ![this.ctx.orgName, this.org.identity.username].includes(username)) {
      throw new NimbaError('INVALID_OPTIONS', `This run works on another org than ${username}. Name the org for the connected app with --org.`)
    }
    const entry = `connected_app/${label}`
    if (connect && !overwrite && await readSecret(entry) !== undefined) {
      throw new NimbaError('SECRET_EXISTS', `The keychain already has a connected app named ${label}. Set overwrite to replace it.`)
    }
    const [client_id, client_secret] = [randomText(85), randomText(32)]
    await deployFiles(this.org, [
      [`connectedApps/${label}.connectedApp`, writeXml('ConnectedApp', {
        contactEmail: email, label,
        oauthConfig: { callbackUrl: 'http://localhost:8080/callback', consumerKey: client_id, consumerSecret: client_secret, scopes: ['Web', 'Full', 'RefreshToken'] },
      })],
      ['package.xml', writeManifest({ ConnectedApp: [label] }, this.org.connection.getApiVersion())],
    ], this.logger)
    this.logger.info(`Created the connected app ${label}.`)
    if (connect) {
      await writeSecret(entry, JSON.stringify({ client_id, client_secret })).catch((error: unknown) => {
        throw new NimbaError('SECRET_NOT_KEPT', `The org has the connected app ${label}, but the keychain did not keep its secret. Find the secret in Salesforce Setup. ${error instanceof Error ? error.message : error}`, { cause: error })
      })
      this.logger.info(`The keychain has its client ID and secret, as nimba/${entry}.`)
    }
    return { success: true, data: { client_id } }
  }
}

const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_'
const randomText = (length: number) => Array.from({ length }, () => characters[randomInt(characters.length)]).join('')
