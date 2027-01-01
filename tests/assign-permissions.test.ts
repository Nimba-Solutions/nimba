import { afterEach, expect, it } from 'vitest'
import { AssignPermissionSets } from '../src/tasks/assign-permissions.js'
import { localOrg, records, type Received } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

async function assign(api_names: string, sets: object[], { held = [] as object[], namespace = null as string | null, fail = false } = {}) {
  const reply = ({ soql, body }: Received) => {
    if (soql?.includes('FROM User')) return records({ Id: '005A', Username: 'admin@example.com' })
    if (soql?.includes('FROM PermissionSetAssignment')) return records(...held)
    if (soql) return records(...sets)
    return body.records.map(() => fail ? { success: false, errors: [{ statusCode: 'X', message: 'No license seat.' }] } : { id: '0Pa', success: true, errors: [] })
  }
  const server = await localOrg(reply, { namespace })
  close = server.close
  const result = await new AssignPermissionSets({ projectDir: '.', org: server.org } as never, { api_names }).run()
  return { result, inserted: server.received.flatMap(request => request.body?.records ?? []) }
}
const set = (Id: string, Name: string, NamespacePrefix: string | null = null) => ({ Id, Name, NamespacePrefix })

it('assigns only what the user does not hold', async () => {
  const { result, inserted } = await assign('Sales, Support', [set('0PSa', 'Sales'), set('0PSb', 'Support')],
    { held: [{ AssigneeId: '005A', PermissionSetId: '0PSa' }] })
  expect(result).toMatchObject({ success: true, data: { assigned: 1 } })
  expect(inserted).toMatchObject([{ AssigneeId: '005A', PermissionSetId: '0PSb' }])
})

it('writes nothing when every set is already assigned', async () => {
  const { result, inserted } = await assign('Sales', [set('0PSa', 'Sales')], { held: [{ AssigneeId: '005A', PermissionSetId: '0PSa' }] })
  expect(result).toMatchObject({ success: true, data: { assigned: 0 } })
  expect(inserted).toEqual([])
})

it('tells a packaged set from a local one with the same name', async () => {
  const both = [set('0PSa', 'Sales'), set('0PSp', 'Sales', 'npsp')]
  expect((await assign('npsp__Sales', both)).inserted).toMatchObject([{ PermissionSetId: '0PSp' }])
  await close()
  expect((await assign('Sales', both)).inserted).toMatchObject([{ PermissionSetId: '0PSa' }])
})

it('refuses a missing or ambiguous name before it writes', async () => {
  const missing = await assign('Sales, Nope', [set('0PSa', 'Sales')])
  expect(missing.result.error).toMatchObject({ code: 'PERMISSION_NOT_FOUND' })
  await close()
  const ambiguous = await assign('Sales', [set('0PSa', 'Sales'), set('0PSp', 'Sales', 'mine')], { namespace: 'mine' })
  expect(ambiguous.result.error).toMatchObject({ code: 'PERMISSION_AMBIGUOUS' })
  expect([...missing.inserted, ...ambiguous.inserted]).toEqual([])
})

it("fails with Salesforce's reason when it refuses an assignment", async () => {
  const { result } = await assign('Sales', [set('0PSa', 'Sales')], { fail: true })
  expect(result.error).toMatchObject({ code: 'ASSIGNMENT_FAILED', message: expect.stringContaining('No license seat.') })
})
