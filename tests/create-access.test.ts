import { afterEach, expect, it } from 'vitest'
import { CreateBlankProfile, CreatePermissionSet } from '../src/tasks/create-access.js'
import { localOrg, records, type Received } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

async function run(Task: typeof CreatePermissionSet | typeof CreateBlankProfile, options: object, { refuseAssignment = false } = {}) {
  const server = await localOrg(({ soql, path, body }: Received) => {
    if (soql?.includes('FROM UserLicense')) return records(...soql.includes("'Salesforce'") ? [{ Id: '100A' }] : [])
    if (soql?.includes('FROM User')) return records({ Id: '005A', Username: 'admin@example.com' })
    if (soql?.includes('FROM PermissionSet ')) return records({ Id: '0PSnew', Name: 'Bulk', NamespacePrefix: null })
    if (soql) return records()
    if (body?.records) return [refuseAssignment ? { success: false, errors: [{ statusCode: 'X', message: 'No license seat.' }] } : { id: '0Pa', success: true, errors: [] }]
    return { id: path.endsWith('/Profile') ? '00enew' : '0PSnew', success: true, errors: [] }
  })
  close = server.close
  const result = await new Task({ projectDir: '.', org: server.org } as never, options as never).run()
  return { result, created: server.received.filter(request => request.method === 'POST').map(request => request.body.records?.[0] ?? request.body) }
}

it('creates a permission set and assigns it to the running user', async () => {
  const { result, created } = await run(CreatePermissionSet, { api_name: 'Bulk', user_permissions: 'PermissionsBulkApiHardDelete,PermissionsApiEnabled' })
  expect(result).toMatchObject({ success: true, data: { permission_set_id: '0PSnew' } })
  expect(created).toMatchObject([
    { Name: 'Bulk', Label: 'Bulk', PermissionsBulkApiHardDelete: true, PermissionsApiEnabled: true }, { AssigneeId: '005A', PermissionSetId: '0PSnew' }])
})

it('says which permission set exists when its assignment fails', async () => {
  const { result } = await run(CreatePermissionSet, { api_name: 'Bulk', user_permissions: [] }, { refuseAssignment: true })
  expect(result.error).toMatchObject({ code: 'ASSIGNMENT_FAILED', message: expect.stringMatching(/Bulk \(0PSnew\) was created, but not assigned.*No license seat/) })
})

it('creates a profile with the license it names, or with an ID', async () => {
  const named = await run(CreateBlankProfile, { name: 'Blank' })
  expect(named.result).toMatchObject({ success: true, data: { profile_id: '00enew' } })
  expect(named.created).toEqual([{ Name: 'Blank', Description: '', UserLicenseId: '100A' }])
  await close()
  expect((await run(CreateBlankProfile, { name: 'Blank', license: 'Nope', license_id: '100B' })).created).toMatchObject([{ UserLicenseId: '100B' }])
  await close()
  expect((await run(CreateBlankProfile, { name: 'Blank', license: 'Nope' })).result.error).toMatchObject({ code: 'LICENSE_NOT_FOUND' })
})
