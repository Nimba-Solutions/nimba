import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { writePolicy } from '../src/salesforce/guards.js'
import { PushToOrgs, PushToSubscribers, ReportPushFailures } from '../src/tasks/push-upgrade.js'
import { localOrg, records, type Received } from './server.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closing.splice(0)) await close() })
const org = (number: number) => `00D${String(number).padStart(12, '0')}`
const version = (Id: string, MajorVersion: number, MinorVersion: number, ReleaseState = 'Released', BuildNumber = 1) => ({ Id, ReleaseState, MajorVersion, MinorVersion, PatchVersion: 0, BuildNumber })
const versions = [version('v10', 1, 0), version('v11', 1, 1), version('v12b', 1, 2, 'Beta', 3), version('v12', 1, 2), version('v13', 1, 3)]
type State = { subscribers?: (soql: string) => object[]; tree?: (keys: string[]) => unknown; status?: string; jobs?: object[]; approve?: boolean; update?: () => unknown }

/** The production org that publishes a package. `tree` answers each batch of orgs. */
async function publisher({ subscribers = () => [], tree = () => ({ hasErrors: false }), status = 'Succeeded', jobs = [], approve = true, update = () => new Response(null, { status: 204 }) }: State = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  const asked = vi.fn(async () => approve)
  const server = await localOrg(({ method, path, soql, body }) => {
    if (soql?.includes('FROM MetadataPackage ')) return records(...soql.includes("'gone'") ? [] : [{ Id: '033' }])
    if (soql?.includes('FROM MetadataPackageVersion')) return records(...versions)
    if (soql?.includes('FROM PackageSubscriber')) return records(...subscribers(soql))
    if (soql?.includes('FROM PackagePushRequest')) return records({ Status: status })
    if (soql?.includes('FROM PackagePushJob')) return records(...jobs)
    if (path.endsWith('/composite/tree/PackagePushJob')) return tree(body.records.map((record: { SubscriberOrganizationKey: string }) => record.SubscriberOrganizationKey))
    return method === 'PATCH' ? update() : { id: '0DV', success: true, errors: [] }
  }, { kind: 'production', guards: [writePolicy({ scratch: 'allow', sandbox: 'confirm', production: 'confirm' }, asked)] })
  closing.push(server.close, () => rm(directory, { recursive: true }))
  const context = { projectDir: directory, org: server.org } as never
  const writes = () => server.received.filter(({ soql }) => !soql).map(({ method, path, body }: Received) => ({ method, path: path.replace(/^.*\/v64\.0\//, ''), body }))
  return { directory, context, asked, writes, received: server.received,
    list: (options: object) => new PushToOrgs(context, { namespace: 'app', version: '1.2', orgs: 'orgs.txt', ...options }).run(),
    query: (options: object) => new PushToSubscribers(context, { namespace: 'app', version: '1.2', ...options }).run() }
}
const refusal = (keys: string[], statusCode: string, message = 'No.') =>
  new Response(JSON.stringify({ hasErrors: true, results: keys.map(referenceId => ({ referenceId, errors: [{ statusCode, message }] })) }), { status: 400 })

it('schedules the listed orgs once each, without the ones that Salesforce refuses, and asks before the first change', async () => {
  const { directory, list, writes, asked } = await publisher({ tree: keys => keys.includes(org(2)) ? refusal([org(2)], 'INVALID_OPERATION') : { hasErrors: false } })
  await writeFile(join(directory, 'orgs.txt'), `${org(1)} Acme\n\n${org(2)}\r\n${org(1)}AAA\n${org(3)}`)
  const start = '2099-01-31T06:00'
  expect(await list({ start_time: start, batch_size: 2 })).toMatchObject({ success: true, data: { request_id: '0DV' } })
  const added = (...keys: string[]) => ({ method: 'POST', path: 'composite/tree/PackagePushJob', body: { records: keys.map(key => (
    { attributes: { type: 'PackagePushJob', referenceId: key }, PackagePushRequestId: '0DV', SubscriberOrganizationKey: key })) } })
  expect(writes()).toEqual([
    { method: 'POST', path: 'sobjects/PackagePushRequest', body: { PackageVersionId: 'v12', ScheduledStartTime: '2099-01-31T06:00:00.000Z' } },
    added(`${org(1)}AAA`, org(2)), added(`${org(1)}AAA`), added(org(3)),
    { method: 'PATCH', path: 'sobjects/PackagePushRequest/0DV', body: { Status: 'Pending' } },
  ])
  expect(asked).toHaveBeenCalledTimes(1)
})

it('creates nothing without approval, in a dry run, or when an option is wrong', async () => {
  const { directory, list, query, writes, received } = await publisher({ approve: false, subscribers: () => [{ OrgKey: org(1) }] })
  await writeFile(join(directory, 'orgs.txt'), org(1))
  await writeFile(join(directory, 'wrong.txt'), `${org(1)}\nOrganizationId`)
  await writeFile(join(directory, 'orgs.csv'), `"Name","OrganizationId"\r\n"Acme, ""Inc""",${org(1)}\r\n`)
  expect((await query({ dry_run: true })).success).toBe(true)
  expect((await list({ orgs: undefined, csv: 'orgs.csv', dry_run: true })).success).toBe(true)
  for (const [options, code] of [
    [{ csv: 'orgs.csv' }, 'INVALID_OPTIONS'], [{ orgs: undefined, csv: 'orgs.csv', csv_field_name: 'Key' }, 'INVALID_OPTIONS'], [{ orgs: 'wrong.txt' }, 'INVALID_OPTIONS'],
    [{ start_time: '2020-01-01T00:00Z' }, 'INVALID_OPTIONS'], [{ start_time: 'soon' }, 'INVALID_OPTIONS'], [{ version: '9.9' }, 'VERSION_NOT_FOUND'],
    [{ version_id: '04t000000000009' }, 'VERSION_NOT_FOUND'], [{ namespace: 'gone' }, 'PACKAGE_NOT_FOUND'], [{ namespace: null }, 'NAMESPACE_REQUIRED'],
  ] as const) expect((await list(options)).error, JSON.stringify(options)).toMatchObject({ code })
  expect(received.filter(({ soql }) => !soql)).toEqual([])
  expect((await list({})).error).toMatchObject({ code: 'WRITE_DECLINED' })
  expect(writes()).toEqual([])
})

it('explains the error of an org that publishes no package', async () => {
  const { org: other, close } = await localOrg(() => new Response(JSON.stringify([{ errorCode: 'INVALID_TYPE', message: "sObject type 'X' is not supported." }]), { status: 400 }))
  closing.push(close)
  const context = { projectDir: '.', org: other } as never
  expect((await new PushToSubscribers(context, { namespace: 'app', version: '1.2' }).run()).error).toMatchObject({ code: 'NOT_A_PUBLISHER' })
  expect((await new ReportPushFailures(context, { request_id: '0DV' }).run()).error).toMatchObject({ code: 'NOT_A_PUBLISHER' })
})

it('selects the subscribers on older versions, or only those from a version on', async () => {
  const asked: string[] = []
  const { query } = await publisher({ subscribers: soql => { asked.push(soql.replace(/^.* WHERE /, '')); return [] } })
  await query({ subscriber_where: "OrgType = 'Sandbox'" })
  await query({ min_version: '1.0' })
  const active = "OrgStatus != 'Inactive' AND InstalledStatus = 'i'"
  expect(asked).toEqual([
    `${active} AND (OrgType = 'Sandbox') AND MetadataPackageVersionId NOT IN ('v12', 'v13')`,
    `${active} AND MetadataPackageVersionId = 'v10'`, `${active} AND MetadataPackageVersionId = 'v11'`,
  ])
  expect((await query({ version: '1.0', min_version: '1.0' })).error).toMatchObject({ code: 'VERSION_NOT_FOUND' })
})

it('cancels the request and never starts it when an org cannot be added, or when none is left', async () => {
  const canceled = { method: 'PATCH', path: 'sobjects/PackagePushRequest/0DV', body: { Status: 'Canceled' } }
  const failing = await publisher({ subscribers: () => [{ OrgKey: org(1) }], tree: keys => refusal(keys, 'INSUFFICIENT_ACCESS', 'Not allowed.') })
  expect((await failing.query({})).error).toMatchObject({ code: 'PUSH_NOT_STARTED', message: expect.stringMatching(/Not allowed\. .*0DV is canceled/) })
  expect(failing.writes().slice(2)).toEqual([canceled])
  const empty = await publisher({ subscribers: () => [{ OrgKey: org(1) }], tree: keys => refusal(keys, 'DUPLICATE_VALUE') })
  expect(await empty.query({})).toMatchObject({ success: true, data: {} })
  expect(empty.writes().slice(2)).toEqual([canceled])
})

it('says that the push may run when Salesforce does not answer the last change, and sends it once', async () => {
  const { query, writes } = await publisher({ subscribers: () => [{ OrgKey: org(1) }], update: () => undefined })
  expect((await query({})).error).toMatchObject({ code: 'PUSH_UNKNOWN', message: expect.stringContaining('0DV') })
  expect(writes().filter(({ method }) => method === 'PATCH')).toHaveLength(1)
})

it('sends a batch again after a passing fault, waits for a push that starts now, and logs why orgs failed', async () => {
  let tries = 0
  const error = { ErrorType: 'InstallFailed', ErrorTitle: 'Apex', ErrorMessage: 'Broken', ErrorDetails: null }
  const { directory, context } = await publisher({
    tree: keys => tries++ ? { hasErrors: false } : refusal(keys, 'UNKNOWN_EXCEPTION', 'Something bad has happened. Oh no.'),
    status: 'Failed', jobs: [org(1), org(2)].map(SubscriberOrganizationKey => ({ SubscriberOrganizationKey, Status: 'Failed', PackagePushErrors: records(error) })),
  })
  await writeFile(join(directory, 'orgs.txt'), `${org(1)}\n${org(2)}`)
  const lines: string[] = []
  const log = (...parts: unknown[]) => { lines.push(parts.filter(part => typeof part === 'string').join(' ')) }
  const logger = { info: log, warn: log, error: log, debug() {}, child: () => logger }
  const task = new PushToOrgs({ ...context as object, logger } as never, { namespace: 'app', version: '1.2', orgs: 'orgs.txt', start_time: 'now' })
  expect((await task.run()).success).toBe(true)
  expect(tries).toBe(2)
  expect(lines).toEqual(expect.arrayContaining([expect.stringContaining('ended as Failed: 2 org(s) failed'), '2 org(s) failed with InstallFailed: Apex: Broken']))
})

it('writes the failures of a push to a CSV file, sorted by stack trace', async () => {
  const job = (key: string, error?: object) => ({ SubscriberOrganizationKey: key, Status: 'Failed', PackagePushErrors: error ? records(error) : null })
  const { directory, context } = await publisher({
    subscribers: () => [{ OrgKey: `${org(1)}AAA`, OrgName: 'Acme "A", Inc', OrgType: 'Sandbox', OrgStatus: 'Active', InstanceName: 'NA1' }],
    jobs: [
      job(org(1), { ErrorSeverity: 'Severe', ErrorTitle: 'Gack', ErrorType: 'Install', ErrorMessage: 'See 12-34 (-56)' }),
      job(org(2), { ErrorTitle: 'Package Uninstalled', ErrorMessage: null }), job(org(3)),
    ],
  })
  expect((await new ReportPushFailures(context, { request_id: '0DV', ignore_errors: 'Package Uninstalled' }).run()).success).toBe(true)
  expect((await readFile(join(directory, 'push_fails.csv'), 'utf8')).split('\r\n')).toEqual([
    '"OrganizationId","OrgName","OrgType","OrgStatus","InstanceName","ErrorSeverity","ErrorTitle","ErrorType","ErrorMessage","Gack Id","Stacktrace Id"',
    `"${org(3)}","","","","","","","","","",""`,
    `"${org(1)}","Acme ""A"", Inc","Sandbox","Active","NA1","Severe","Gack","Install","See 12-34 (-56)","12-34","-56"`, '',
  ])
})
