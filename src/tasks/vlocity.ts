import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import type { ApiVersion } from '../metadata/metadata-api.js'
import { deployRemoteSites } from './add-remote-site-settings.js'
import { editVersion, versionOption } from './edit-metadata.js'
import { runTool, type Tool } from './external-tool.js'
import { noFiles, type Installable } from './installable.js'
import { OrgTask } from './task.js'

const vlocity: Tool = { command: 'vlocity', install: 'npm install --global vlocity' }
const extraOption: OptionSpecs = { extra: { type: 'string', description: 'More arguments for the vlocity command.' } }

/** The words of a command line. Quotes keep a word with spaces together. */
const words = (line = '') => [...line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(([word]) => word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'))

abstract class VlocityTask<Options extends { extra?: string }> extends OrgTask<Options> {
  /** Nimba cannot tell what the tool does in the org, so every command counts as one that changes it. */
  protected async vlocity(args: readonly string[]): Promise<TaskResult> {
    const { code, output } = await this.org.whileAnotherProgramWrites('vlocity', () => runTool(vlocity, { args: [...args, ...words(this.options.extra)] }, this.ctx))
    if (code !== 0) throw new NimbaError('VLOCITY_FAILED', `The vlocity command failed with exit code ${code}.\n${output}`)
    return { success: true }
  }

  protected async job(command: string, file: string): Promise<TaskResult> {
    return this.vlocity([command, '-job', file, '-sfdx.username', this.org.identity.username])
  }
}

export class Vlocity extends VlocityTask<{ command: string; extra?: string }> {
  static override description = 'Run a command of the Vlocity Build tool. The command says which org it uses.'
  static override optionsSchema: OptionSpecs = {
    command: { type: 'string', required: true, minLength: 1, description: 'The command, without vlocity.' }, ...extraOption,
  }

  execute(): Promise<TaskResult> { return this.vlocity(words(this.options.command)) }
}

const jobFile: OptionSpecs = { job_file: { type: 'string', required: true, minLength: 1, description: 'The job file of the Vlocity Build tool.' } }

export class VlocityPackExport extends VlocityTask<{ job_file: string; extra?: string }> {
  static override description = 'Export DataPacks from the org with the Vlocity Build tool.'
  static override optionsSchema: OptionSpecs = { ...jobFile, ...extraOption }

  execute(): Promise<TaskResult> { return this.job('packExport', this.options.job_file) }
}

export class VlocityPackDeploy extends VlocityTask<{ job_file: string; extra?: string; npm_auth_key_env?: string }> {
  static override description = 'Deploy DataPacks to the org with the Vlocity Build tool.'
  static override optionsSchema: OptionSpecs = {
    ...jobFile, ...extraOption,
    npm_auth_key_env: { type: 'string', default: 'OMNIOUT_TOKEN', description: 'The environment variable with the token for Vlocity\'s npm repository, which compiling on this computer needs.' },
  }

  async execute(): Promise<TaskResult> {
    const { job_file, npm_auth_key_env = 'OMNIOUT_TOKEN' } = this.options
    const key = process.env[npm_auth_key_env]
    if (!key) return this.job('packDeploy', job_file)
    const file = resolve(this.ctx.projectDir, job_file)
    const job = await readFile(file, 'utf8').catch((error: unknown) => {
      throw new NimbaError('PATH_NOT_FOUND', `Cannot read the job file ${file}.`, { cause: error })
    })
    if (job.includes('npmAuthKey')) {
      this.logger.warn(`${job_file} sets npmAuthKey, so ${npm_auth_key_env} is not used.`)
      return this.job('packDeploy', job_file)
    }
    // The tool takes the key only from a job file. A copy beside the original keeps the key out of the project's file, and relative paths working.
    const copy = join(dirname(file), `.nimba-${randomUUID()}-${basename(file)}`)
    try {
      await writeFile(copy, `${job}\nnpmAuthKey: ${JSON.stringify(key)}\n`, { mode: 0o600 })
      return await this.job('packDeploy', copy)
    } finally {
      await rm(copy, { force: true })
    }
  }
}

const myDomain = '.my.salesforce.com'

/** The sites that OmniStudio calls, by name. They depend on the address and the instance of the org. */
export function omniStudioSites(instanceUrl: string, instance: string, namespace: string): Record<string, string> {
  const { origin, hostname } = new URL(instanceUrl)
  if (!hostname.endsWith(myDomain)) throw new NimbaError('NOT_SUPPORTED', `The address of the org does not end in ${myDomain}, so Nimba cannot work out its OmniStudio sites.`)
  // The domain of a sandbox or a scratch org has its kind as a second part, such as name.scratch.my.salesforce.com.
  const [name, ...kind] = origin.slice(0, -myDomain.length).split('.')
  return {
    OmniStudioVisualforce: `${name}--${namespace}.${instance}.visual.force.com`,
    OmniStudioLegacyVisualforce: `${[`${name}--${namespace}`, ...kind].join('.')}.vf.force.com`,
    OmniStudioLightning: `${[name, ...kind].join('.')}.lightning.force.com`,
  }
}

export class DeployOmniStudioSiteSettings extends OrgTask<{ namespace?: string; api_version?: ApiVersion | null }> {
  static override description = 'Create the remote sites that OmniStudio needs. A site with the same name is replaced.'
  static override optionsSchema: OptionSpecs = { namespace: { type: 'string', default: 'omnistudio', description: 'The namespace of the OmniStudio package.' }, ...versionOption }
  static installable: Installable = { files: noFiles, repeatable: true }

  async execute(): Promise<TaskResult> {
    const { connection } = this.org
    const [row] = await this.org.query<{ InstanceName: string }>('SELECT InstanceName FROM Organization')
    const sites = omniStudioSites(connection.instanceUrl, row!.InstanceName, this.options.namespace || 'omnistudio')
    await deployRemoteSites(this.org, Object.entries(sites).map(([full_name, url]) =>
      ({ full_name, url, is_active: true, description: '', disable_protocol_security: false })), editVersion(this.org, this.options.api_version), this.logger)
    return { success: true }
  }
}
