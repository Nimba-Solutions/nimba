import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { AddRemoteSiteSettings } from '../src/tasks/add-remote-site-settings.js'
import { DeployOrgSettings } from '../src/tasks/deploy-org-settings.js'
import { metadataOrg, writeFiles } from './metadata.js'
import { deployedFiles, isDeploy } from './soap.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(() => rm(directory, { recursive: true, force: true }))

/** Runs the task, and returns the files of its deployment without white space between tags. */
async function run(Task: typeof DeployOrgSettings | typeof AddRemoteSiteSettings, options: object) {
  const { org, received, close } = await metadataOrg({})
  try {
    const result = await new Task({ projectDir: directory, org } as never, options as never).run()
    const deploy = received.find(request => isDeploy(request) && request.body.includes('ZipFile'))
    const files = Object.entries(deploy ? await deployedFiles(deploy) : {}).map(([name, text]) => [name, text.replace(/>\s+</g, '><')])
    return { result, files: Object.fromEntries(files) as Record<string, string> }
  } finally {
    await close()
  }
}

it('applies the settings of a definition file, and lets the options win over them', async () => {
  await writeFiles(directory, { 'orgs/dev.json': JSON.stringify({ edition: 'Developer', settings: { chatterSettings: { enableChatter: false, enableOther: true } } }) })
  const { result, files } = await run(DeployOrgSettings, {
    definition_file: 'orgs/dev.json', settings: { chatterSettings: { enableChatter: true } }, object_settings: { account: { sharingModel: 'private' } }, api_version: 60,
  })
  expect(result.success).toBe(true)
  expect(Object.keys(files).sort()).toEqual(['objects/Account.object', 'package.xml', 'settings/Chatter.settings'])
  expect(files['settings/Chatter.settings']).toContain('<enableChatter>true</enableChatter><enableOther>true</enableOther>')
  expect(files['objects/Account.object']).toContain('<sharingModel>Private</sharingModel>')
  expect(files['package.xml']).toContain('<version>60.0</version>')
})

it('deploys nothing when there are no settings', async () => {
  await writeFiles(directory, { 'orgs/dev.json': '{ "edition": "Developer", "settings": {} }' })
  expect(await run(DeployOrgSettings, { definition_file: 'orgs/dev.json' })).toMatchObject({ result: { success: true }, files: {} })
})

it('creates remote sites, and refuses one without a URL', async () => {
  const { files } = await run(AddRemoteSiteSettings, { api_version: 60, records: [{ full_name: 'Site', url: 'https://example.com?a&b', is_active: true }] })
  expect(files['remoteSiteSettings/Site.remoteSite']).toContain('<disableProtocolSecurity>false</disableProtocolSecurity><isActive>true</isActive><url>https://example.com?a&amp;b</url>')
  expect(files['package.xml']).toContain('<members>Site</members><name>RemoteSiteSetting</name>')
  expect(files['package.xml']).toContain('<version>60.0</version>')
  expect((await run(AddRemoteSiteSettings, { records: [{ full_name: 'Site', is_active: true }] })).result.error).toMatchObject({ code: 'INVALID_OPTIONS' })
})
