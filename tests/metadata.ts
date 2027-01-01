import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import { vi } from 'vitest'
import { ProjectOrgs } from '../src/orgs/project-orgs.js'
import { Project } from '../src/project.js'
import { Org } from '../src/salesforce/org.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { localOrg, type Received } from './server.js'
import { deployAnswer, deployedFiles, isDeploy } from './soap.js'

export async function writeFiles(directory: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true })
    await writeFile(join(directory, name), content)
  }
}

const envelope = (response: string, content: string) =>
  '<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body>'
  + `<${response} xmlns="http://soap.sforce.com/2006/04/metadata">${content}</${response}></soapenv:Body></soapenv:Envelope>`

type Given = { kind?: OrgKind; retrieved?: Record<string, string>; reply?: (request: Received) => unknown; listed?: (body: string) => string }

/** A local org that accepts deployments, and answers a retrieve with these metadata-format files. `listed` answers a describe or a list with XML. */
export async function metadataOrg({ kind, retrieved = {}, reply = () => ({}), listed = () => '' }: Given) {
  const zipped = (folder: string) => {
    const zip = new JSZip()
    for (const [name, content] of Object.entries(retrieved)) zip.file(folder + name, content)
    return zip.generateAsync({ type: 'base64' })
  }
  const [single, inFolder] = [await zipped(''), await zipped('unpackaged/')]
  let zipFile = inFolder
  const server = await localOrg(request => {
    if (!request.path.includes('/Soap/')) return reply(request)
    const question = /<(describeMetadata|listMetadata)\b/.exec(request.body)?.[1]
    if (question) return envelope(`${question}Response`, listed(request.body))
    if (!/retrieve/i.test(request.body)) return deployAnswer(request)
    // Salesforce leaves out the folder only when the request asks for a single package.
    if (!request.body.includes('checkRetrieveStatus')) zipFile = /<singlePackage>true</.test(request.body) ? single : inFolder
    const [operation, result] = request.body.includes('checkRetrieveStatus')
      ? ['checkRetrieveStatus', `<id>09S</id><done>true</done><success>true</success><status>Succeeded</status><zipFile>${zipFile}</zipFile>`]
      : ['retrieve', '<id>09S</id><done>false</done>']
    return envelope(`${operation}Response`, `<result>${result}</result>`)
  }, { kind })
  // The deploy library asks for these, and only the connection of @salesforce/core has them.
  Object.assign(server.org.connection, {
    retrieveMaxApiVersion: async () => '64.0', getApiVersion: () => '64.0', getAuthInfoFields: () => ({}), getUsername: () => 'admin@example.com',
  })
  return server
}

/** Run a task or flow of the project in `directory` against a local org. `deployed` holds the files of each deployment. */
export async function runInOrg<Result>(directory: string, given: Given, use: (project: Project, org: string) => Promise<Result>) {
  const { org, received, close } = await metadataOrg(given)
  vi.spyOn(Org, 'connect').mockResolvedValue(org)
  vi.spyOn(ProjectOrgs.prototype, 'username').mockResolvedValue('admin@example.com')
  try {
    const result = await use(await Project.load(directory), 'local')
    return { result, received, deployed: await Promise.all(received.filter(request => isDeploy(request) && request.body.includes('ZipFile')).map(deployedFiles)) }
  } finally {
    vi.restoreAllMocks()
    await close()
  }
}
