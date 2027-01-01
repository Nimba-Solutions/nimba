import { afterEach, expect, it } from 'vitest'
import { parseVersion, satisfies } from '../src/packages/versions.js'
import { InstallPackage } from '../src/tasks/install-package.js'
import { localOrg, records, type Received } from './server.js'
import { deployAnswer, deployedFiles, isDeploy } from './soap.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

const id = '04t000000000001AAA'
const key = 'open <sesame>'
const installed = (SubscriberPackageVersionId: string, NamespacePrefix: string | null, [major, minor, patch, build]: number[], IsBeta = false) => ({
  SubscriberPackage: { NamespacePrefix }, SubscriberPackageVersionId,
  SubscriberPackageVersion: { MajorVersion: major, MinorVersion: minor, PatchVersion: patch, BuildNumber: build, IsBeta },
})

/** An org that holds `packages`, and that answers each install attempt with the next of `outcomes`: ok, unknown and then ok, or an error. */
async function org(outcomes: string[], packages: object[] = [], running: object[] = []) {
  const logged: string[] = []
  let outcome = 'ok'
  const status = () => outcome === 'ok' ? { Id: '0Hf', Status: 'SUCCESS', Errors: null } : { Id: '0Hf', Status: 'ERROR', Errors: { errors: [{ message: outcome }] } }
  const server = await localOrg((request: Received) => {
    const { soql, path } = request
    if (soql?.includes('InstalledSubscriberPackage')) return records(...packages)
    if (soql?.includes("'IN_PROGRESS'")) return records(...running)
    if (soql && outcome === 'unknown') {
      outcome = 'ok'
      return records({ Id: '0Hf', Status: 'UNKNOWN', Errors: null })
    }
    if (soql) return records(status())
    if (!path.includes('/Soap/') || isDeploy(request)) outcome = outcomes.shift()!
    return path.includes('/Soap/') ? deployAnswer(request, outcome === 'ok' ? undefined : outcome) : { id: '0Hf', success: true, errors: [] }
  })
  close = server.close
  const log = (message: unknown) => { logged.push(String(message)) }
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger }
  const writes = () => server.received.filter(({ soql, body }) => !soql && !String(body).includes('checkDeployStatus'))
  const run = (options: object) => new InstallPackage({ projectDir: '.', org: server.org, logger } as never, { retry_interval: 0, retry_interval_add: 0, ...options } as never).run()
  return { run, writes, logged }
}

it('installs by version ID, with the installation key and without logging it', async () => {
  const { run, writes, logged } = await org(['ok'])
  expect(await run({ version: id, password: key })).toMatchObject({ success: true, data: { installed: true } })
  expect(writes().map(request => request.body)).toMatchObject([{ SubscriberPackageVersionKey: id, Password: key, SecurityType: 'FULL', EnableRss: true }])
  expect(logged.join()).not.toContain('sesame')
})

it('shows an ID with its number and in the format that the options say', async () => {
  const { run, logged } = await org([], [installed(id, 'npsp', [1, 10, 0, 1])])
  await run({ version: id, name: 'Our package', version_number: '1.10', base_package_url_format: 'https://example.com/{}' })
  expect(logged).toContain(`Checking Our package 1.10 (https://example.com/${id}).`)
})

it('sends nothing when the org has the version, so an interrupted step can run again', async () => {
  const { run, writes } = await org([], [installed(id, 'npsp', [1, 10, 0, 1])])
  expect(await run({ version: id.slice(0, 15) })).toMatchObject({ success: true, data: { installed: false } })
  expect(await run({ version: '1.9', namespace: 'npsp' })).toMatchObject({ success: true, data: { installed: false } })
  expect(writes()).toEqual([])
})

it('waits for an install that an interrupted run already started', async () => {
  const { run, writes } = await org([], [], [{ Id: '0Hf', Status: 'IN_PROGRESS' }])
  expect(await run({ version: id })).toMatchObject({ success: true, data: { installed: true } })
  expect(writes()).toEqual([])
})

it('waits while Salesforce does not know the status of an install', async () => {
  const { run } = await org(['unknown'])
  expect(await run({ version: id })).toMatchObject({ success: true, data: { installed: true } })
})

it('upgrades by namespace and number', async () => {
  const { run, writes } = await org(['ok'], [installed(id, 'npsp', [1, 9, 0, 4])])
  expect(await run({ version: '1.10', namespace: 'npsp', password: key })).toMatchObject({ success: true, data: { installed: true } })
  const xml = (await deployedFiles(writes()[0]!))['installedPackages/npsp.installedPackage']
  expect(xml).toContain('<versionNumber>1.10</versionNumber>')
  expect(xml).toContain('<password>open &#60;sesame&#62;</password>')
})

it.each([{ version: id }, { version: '1.10', namespace: 'npsp' }])('tries again while the version is not available, and stops at a real failure: %o', async options => {
  const { run, writes } = await org(['This package is not yet available', 'Missing feature: Chatter', 'ok'])
  expect((await run(options)).error).toMatchObject({ code: 'PACKAGE_INSTALL_FAILED',
    message: 'Salesforce rejected the package installation.\nMissing feature: Chatter' })
  expect(writes()).toHaveLength(2)
})

it('refuses to put an installation key in a release', async () => {
  await expect(InstallPackage.installable.files({ password: key }, '.')).rejects.toMatchObject({ code: 'NOT_PUBLISHABLE' })
})

it.each([
  ['1.10', '1.9', true], ['1.9', '1.10', false], ['1.2', '1.2 (Beta 3)', true], ['1.2 (Beta 3)', '1.2', false],
  ['1.2 (Beta 3)', '1.2 (Beta 3)', true], ['1.2 (Beta 2)', '1.2 (Beta 3)', false], ['1.2.1', '1.2', true],
])('says whether %s satisfies %s', (have, want, expected) => expect(satisfies(parseVersion(have), parseVersion(want))).toBe(expected))
