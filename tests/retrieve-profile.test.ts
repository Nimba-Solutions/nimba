import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { RetrieveProfile } from '../src/tasks/retrieve-profile.js'
import { metadataOrg, writeFiles } from './metadata.js'
import { records, type Received } from './server.js'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFiles(directory, { 'sfdx-project.json': '{ "packageDirectories": [{ "path": "app", "default": true }] }', 'app/.keep': '', 'src/package.xml': '<Package/>', 'src/profiles/Admin.profile': 'old' })
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const answers: [string, object[]][] = [
  ['FROM Profile', [{ Id: '00eA', Name: 'System Administrator' }, { Id: '00eB', Name: 'Mine' }]],
  ['FROM SetupEntityAccess', [{ SetupEntityId: '01pA', SetupEntityType: 'ApexClass' }, { SetupEntityId: '300A', SetupEntityType: 'FlowDefinition' }, { SetupEntityId: 'x', SetupEntityType: 'Unknown' }]],
  ['FROM ObjectPermissions', [{ SobjectType: 'Account' }]],
  ['FROM PermissionSetTabSetting', [{ Name: 'standard-Account' }]],
  ["FROM ApexClass WHERE Id IN ('01pA')", [{ Name: 'Tool', NamespacePrefix: 'ns' }]],
  ["FROM FlowDefinitionView WHERE DurableId IN ('300A')", [{ ApiName: 'My_Flow' }]],
]

async function retrieve(options: object) {
  const { org, received, close } = await metadataOrg({
    retrieved: { 'profiles/Admin.profile': 'new', 'classes/Tool.cls': 'code' },
    reply: ({ soql }: Received) => records(...answers.find(([query]) => soql?.includes(query))?.[1] ?? []),
  })
  Object.assign(org.connection.metadata, { list: async () => [{ fullName: 'Admin', id: '00eA' }, { fullName: 'Mine', id: '00eB' }] })
  try {
    const result = await new RetrieveProfile({ projectDir: directory, org } as never, options as never).run()
    const request = received.find(({ path, body }) => path.includes('/Soap/') && body.includes('<unpackaged>'))?.body ?? ''
    const members = [...request.matchAll(/<types>(.*?)<\/types>/gs)].map(([, types]) => [/<name>(.*?)</.exec(types)![1], [...types.matchAll(/<members>(.*?)</g)].map(([, name]) => name)])
    return { result, members: Object.fromEntries(members) as Record<string, string[]> }
  } finally {
    await close()
  }
}

it('asks for all that a profile gives access to, and keeps only the profile', async () => {
  const { result, members } = await retrieve({ profiles: 'System Administrator' })
  expect(result).toMatchObject({ success: true, data: { profiles: ['Admin'] } })
  expect(members).toEqual({ Profile: ['Admin'], ApexClass: ['ns__Tool'], Flow: ['My_Flow'], CustomObject: ['Account'], CustomTab: ['standard-Account'] })
  expect(await readdir(join(directory, 'app/main/default'), { recursive: true })).toEqual(['profiles', join('profiles', 'Admin.profile-meta.xml')])
})

it('writes over the profile that a folder has', async () => {
  await retrieve({ profiles: 'Admin', path: 'src' })
  expect(await readdir(join(directory, 'src/profiles'))).toEqual(['Admin.profile'])
  expect(await readFile(join(directory, 'src/profiles/Admin.profile'), 'utf8')).toBe('new')
})

it('fails for a profile the org lacks, unless strict_mode is off and another one exists', async () => {
  const missing = { code: 'PROFILE_NOT_FOUND', message: 'The org has no profile Gone.' }
  expect((await retrieve({ profiles: 'Admin,Gone' })).result.error).toMatchObject(missing)
  expect((await retrieve({ profiles: 'Gone', strict_mode: false })).result.error).toMatchObject(missing)
  expect((await retrieve({ profiles: 'Admin,Gone', strict_mode: false })).result).toMatchObject({ success: true, data: { profiles: ['Admin'] } })
})
