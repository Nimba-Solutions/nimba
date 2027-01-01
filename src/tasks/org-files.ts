import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { exists } from '../metadata/source.js'
import { listOption, toList, type List } from '../options.js'
import type { Org } from '../salesforce/org.js'
import { incomplete, isComplete, refused, report, unanswered, unsent, type Outcome } from '../salesforce/outcomes.js'
import { runningUserId } from '../salesforce/running-user.js'
import { quote } from '../salesforce/soql.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

/** jsforce holds a whole file as base64 text, and the longest text in Node is 512 MB. */
const largestDownload = 380 * 2 ** 20

export class ListFiles extends OrgTask {
  static override description = 'List the files in Salesforce Files and in the libraries of the org.'
  static override outputs = { files: { type: 'array' as const, description: 'The Id, FileName and FileType of each file.' } }

  async execute(): Promise<TaskResult> {
    const rows = await this.org.query<{ Id: string; Title: string; FileType: string }>('SELECT Title, Id, FileType FROM ContentDocument')
    const files = rows.map(({ Id, Title: FileName, FileType }) => ({ Id, FileName, FileType }))
    this.logger.info(`The org has ${files.length} file(s).`)
    for (const { Id, FileName, FileType } of files) this.logger.info(`${Id}  ${FileName}  ${FileType}`)
    return { success: true, data: { files } }
  }
}

type FolderOptions = { path?: string; file_list?: List }
type Version = { Id: string; Title: string; FileType: string; FileExtension: string | null; VersionData: string; ContentDocumentId: string; ContentSize: number }

export class RetrieveFiles extends OrgTask<FolderOptions> {
  static override description = 'Download files from Salesforce Files and from the libraries of the org.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', default: 'Files', description: 'The folder to save the files in.' },
    file_list: listOption('The files to download, as title.extension. Defaults to all of them.'),
  }
  static override outputs = { files: { type: 'array' as const, description: 'The Id, ContentDocumentId, FileName, FileType and path of each file.' } }

  async execute(): Promise<TaskResult> {
    const { path = 'Files', file_list } = this.options
    const wanted = toList(file_list).map(name => ({ name, title: basename(name, extname(name)), type: extname(name).slice(1) }))
    // Salesforce calls the type of a .txt file TEXT, so a name may match by either.
    const conditions = wanted.map(({ title, type }) => type ? `(Title = ${quote(title)} AND (FileExtension = ${quote(type)} OR FileType = ${quote(type)}))` : `Title = ${quote(title)}`)
    const versions = await this.org.query<Version>('SELECT Id, Title, FileType, FileExtension, VersionData, ContentDocumentId, ContentSize FROM ContentVersion WHERE IsLatest = true'
      + (conditions.length ? ` AND (${conditions.join(' OR ')})` : ''))
    const same = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase()
    const missing = wanted.filter(({ title, type }) => !versions.some(file => same(file.Title, title) && (!type || same(file.FileExtension, type) || same(file.FileType, type))))
    if (missing.length) throw new NimbaError('FILE_NOT_FOUND', `The org has no file named ${missing.map(({ name }) => name).join(', ')}.`)
    const large = versions.filter(({ ContentSize }) => ContentSize > largestDownload)
    if (large.length) throw new NimbaError('NOT_SUPPORTED', `Nimba cannot download a file larger than 380 MB, such as ${large[0]!.Title}. Name the other files in file_list.`)

    const folder = resolve(this.ctx.projectDir, path)
    await mkdir(folder, { recursive: true })
    this.logger.info(`Downloading ${versions.length} file(s) to ${folder}.`)
    const files = []
    for (const { Id, ContentDocumentId, Title: FileName, FileType, FileExtension, VersionData } of versions) {
      const file = await freePath(folder, FileName, (FileExtension ?? FileType).toLowerCase())
      await writeFile(file, await this.download(VersionData, FileName), { flag: 'wx' })
      this.logger.info(`Downloaded ${basename(file)}.`)
      files.push({ Id, ContentDocumentId, FileName, FileType, path: file })
    }
    return { success: true, data: { files } }
  }

  private async download(url: string, name: string): Promise<Buffer> {
    // jsforce reads an answer as text, and only this encoding keeps every byte.
    const options = { encoding: 'base64', responseType: 'text/plain' }
    try {
      return Buffer.from(await this.org.connection.request<string>(url, options), 'base64')
    } catch (error) {
      if (error instanceof NimbaError) throw error
      // Salesforce's reason for a refusal is in the same encoding.
      const reason = error instanceof Error && 'errorCode' in error ? Buffer.from(error.message, 'base64').toString() : String(error)
      throw new NimbaError('DOWNLOAD_FAILED', `Salesforce did not send ${name}: ${reason}`, { cause: error })
    }
  }
}

/** A path in the folder that no file has yet. The title comes from the org, so it must not lead out of the folder. */
async function freePath(folder: string, title: string, extension: string): Promise<string> {
  const [name, ending] = [title, extension].map(text => text.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'))
  for (let copy = 0; ; copy++) {
    const path = join(folder, `${name}${copy ? ` (${copy})` : ''}.${ending}`)
    if (!await exists(path)) return path
  }
}

export class UploadFiles extends OrgTask<FolderOptions> {
  static override description = 'Upload the files of a folder to Salesforce Files.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', default: 'Files', description: 'The folder with the files. Its subfolders are left out.' },
    file_list: listOption('The files to upload, inside the folder. Defaults to all of them.'),
  }
  static override outputs = { files: { type: 'array' as const, description: 'The Title, PathOnClient and ContentVersion Id of each file.' } }
  static installable: Installable = {
    repeatable: false,
    files: async ({ path = 'Files', file_list }, projectDir) => (await filesIn(resolve(projectDir, String(path)), file_list as List)).map(name => join(String(path), name)),
  }

  async execute(): Promise<TaskResult> {
    const folder = resolve(this.ctx.projectDir, this.options.path ?? 'Files')
    const names = await filesIn(folder, this.options.file_list)
    const outcomes: Outcome[] = []
    for (const name of names) {
      // After a request with no answer, the org may be out of reach.
      const outcome = outcomes.at(-1)?.state === 'unknown' ? unsent : await upload(this.org, join(folder, name))
      if (outcome.state === 'written') this.logger.info(`Uploaded ${name}, ${outcome.id}.`)
      else this.logger.error(`${name}: ${outcome.error}`)
      outcomes.push(outcome)
    }
    const files = outcomes.flatMap((outcome, index) => outcome.state === 'written' ? [{ ...titleOf(names[index]!), Id: outcome.id }] : [])
    const result = report({ object: 'ContentVersion', operation: 'insert' }, outcomes)
    if (!isComplete([result])) return { success: false, data: { files }, error: incomplete([result], this.logger) }
    return { success: true, data: { files } }
  }
}

/** The names of the files to upload, all of which exist. */
async function filesIn(folder: string, list: List | undefined): Promise<string[]> {
  const wanted = toList(list)
  if (!await exists(folder)) throw new NimbaError('PATH_NOT_FOUND', `There is no folder at ${folder}.`)
  if (!wanted.length) return (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile()).map(({ name }) => name).sort()
  for (const name of wanted) if (!(await stat(join(folder, name)).catch(() => undefined))?.isFile()) throw new NimbaError('FILE_NOT_FOUND', `There is no file ${name} in ${folder}.`)
  return wanted
}

const titleOf = (path: string) => ({ Title: basename(path, extname(path)), PathOnClient: basename(path) })

/** Create a file in the org. */
async function upload(org: Org, path: string): Promise<Outcome> {
  const file = { ...titleOf(path), VersionData: (await readFile(path)).toString('base64') }
  try {
    const result = await org.connection.sobject('ContentVersion').create(file, {
      multipartFileFields: { VersionData: { filename: file.PathOnClient, contentType: 'application/octet-stream' } },
    })
    return result.success ? { state: 'written', id: result.id } : refused(result.errors)
  } catch (error) {
    if (error instanceof NimbaError) throw error
    return error instanceof Error && 'errorCode' in error ? refused([{ errorCode: String(error.errorCode), message: error.message }]) : unanswered(error, 'The upload')
  }
}

export class UploadProfilePhoto extends OrgTask<{ photo: string; where?: string }> {
  static override description = 'Set the profile photo of a user.'
  static override optionsSchema: OptionSpecs = {
    photo: { type: 'string', required: true, description: 'The image file.' },
    where: { type: 'string', description: 'The SOQL condition that finds the user, who must be the only match. Defaults to the running user.' },
  }
  static override outputs = { user_id: { type: 'string' as const, description: 'The ID of the user.' }, content_document_id: { type: 'string' as const, description: 'The ID of the photo in Salesforce Files.' } }
  static installable: Installable = { files: async ({ photo }) => [String(photo)], repeatable: false }

  async execute(): Promise<TaskResult> {
    const { connection } = this.org
    const path = resolve(this.ctx.projectDir, this.options.photo)
    if (!await exists(path)) throw new NimbaError('FILE_NOT_FOUND', `There is no photo at ${path}.`)
    const user = await this.user()
    const uploaded = await upload(this.org, path)
    if (uploaded.state !== 'written') throw new NimbaError('UPLOAD_FAILED', `The photo upload is ${uploaded.state}. ${uploaded.error}`)
    const [version] = await this.org.query<{ ContentDocumentId: string }>(`SELECT ContentDocumentId FROM ContentVersion WHERE Id = ${quote(uploaded.id)}`)
    if (!version) throw new NimbaError('UPLOAD_FAILED', `The org does not show the photo that it just stored as ContentVersion ${uploaded.id}.`)
    const { ContentDocumentId: document } = version
    try {
      await connection.request({
        method: 'POST', url: `/connect/user-profiles/${user}/photo`, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fileId: document }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Without an answer, the photo may be in use.
      if (!(error instanceof Error && 'errorCode' in error)) throw new NimbaError('NO_ANSWER', `Salesforce did not say whether user ${user} has the new photo. The file is ContentDocument ${document}. ${message}`, { cause: error })
      const left = await connection.sobject('ContentDocument').destroy(document).then(({ success }) => !success, () => true)
      throw new NimbaError('PHOTO_REFUSED', `Salesforce refused the photo: ${message}${left ? ` Its file is still in the org, as ContentDocument ${document}.` : ''}`, { cause: error })
    }
    this.logger.info(`User ${user} has a new photo, ContentDocument ${document}.`)
    return { success: true, data: { user_id: user, content_document_id: document } }
  }

  private async user(): Promise<string> {
    const { where } = this.options
    if (!where) return runningUserId(this.org)
    const users = await this.org.query<{ Id: string }>(`SELECT Id FROM User WHERE ${where.replace(/^\s*WHERE\s+/i, '')} LIMIT 2`)
    if (users.length === 1) return users[0]!.Id
    throw new NimbaError(users.length ? 'USER_AMBIGUOUS' : 'USER_NOT_FOUND', users.length ? 'More than one user matches where.' : 'No user matches where.')
  }
}
