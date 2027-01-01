import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RetrieveFiles, UploadFiles, UploadProfilePhoto } from '../src/tasks/org-files.js'
import { localOrg, records } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await mkdir(join(projectDir, 'up/inner'), { recursive: true })
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(projectDir, 'up', name), `text of ${name}`)
})
afterEach(async () => {
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

async function open(reply: Parameters<typeof localOrg>[0]) {
  const server = await localOrg(reply)
  close = server.close
  return { ...server, context: { projectDir, org: server.org, logger: noopLogger } as never }
}
const refused = (status: number, message: string) => Response.json([{ errorCode: 'REFUSED', message }], { status })

it('saves each file inside the folder, whatever its title is, and never over another file', async () => {
  const version = { FileType: 'TEXT', FileExtension: 'txt', VersionData: '/data', ContentSize: 1 }
  const { org, context } = await open(() => records({ ...version, Id: '1', ContentDocumentId: 'd1', Title: '../notes' }, { ...version, Id: '2', ContentDocumentId: 'd2', Title: '../notes' }))
  const content = Buffer.from([0, 255, 10, 200])
  const request = org.connection.request.bind(org.connection)
  vi.spyOn(org.connection, 'request').mockImplementation(((what: unknown, ...rest: []) => what === '/data' ? Promise.resolve(content.toString('base64')) : request(what as string, ...rest)) as never)
  expect(await new RetrieveFiles(context, { path: 'down' }).run()).toMatchObject({ success: true, data: { files: [{ Id: '1' }, { Id: '2' }] } })
  expect(await readdir(join(projectDir, 'down'))).toEqual(['.._notes (1).txt', '.._notes.txt'])
  expect(await readFile(join(projectDir, 'down/.._notes.txt'))).toEqual(content)
})

it('downloads nothing when the org lacks a named file', async () => {
  const { context, received } = await open(() => records({ Title: 'a', FileExtension: 'txt', FileType: 'TEXT' }))
  expect((await new RetrieveFiles(context, { path: 'down', file_list: 'a.txt, b.pdf' }).run()).error).toMatchObject({ code: 'FILE_NOT_FOUND', message: 'The org has no file named b.pdf.' })
  expect(received).toHaveLength(1)
})

it('uploads the files of a folder, and reports what it wrote when Salesforce stops answering', async () => {
  let sent = 0
  const { context, received } = await open(() => ++sent === 1 ? { success: true, id: '068A', errors: [] } : undefined)
  const result = await new UploadFiles(context, { path: 'up' }).run()
  expect(result).toMatchObject({ success: false, data: { files: [{ Title: 'a', PathOnClient: 'a.txt', Id: '068A' }] } })
  expect(received).toHaveLength(2)
  expect(received[0]!.body).toContain('text of a.txt')
})

it('deletes the uploaded file when Salesforce refuses it as a photo', async () => {
  const { context, received } = await open(({ method, path, soql }) => {
    if (soql?.includes('FROM User')) return records({ Id: '005A' })
    if (soql) return records({ ContentDocumentId: '069A' })
    if (path.endsWith('/photo')) return refused(400, 'Too large.')
    return method === 'DELETE' ? new Response(null, { status: 204 }) : { success: true, id: '068A', errors: [] }
  })
  const result = await new UploadProfilePhoto(context, { photo: 'up/a.txt', where: "Alias = 'x'" }).run()
  expect(result.error).toMatchObject({ code: 'PHOTO_REFUSED', message: 'Salesforce refused the photo: Too large.' })
  expect(received.at(-1)).toMatchObject({ method: 'DELETE', path: expect.stringContaining('ContentDocument/069A') })
})

it('changes no photo when where does not match one user', async () => {
  const { context, received } = await open(() => records({ Id: '005A' }, { Id: '005B' }))
  expect((await new UploadProfilePhoto(context, { photo: 'up/a.txt', where: 'IsActive = true' }).run()).error).toMatchObject({ code: 'USER_AMBIGUOUS' })
  expect(received).toHaveLength(1)
})
