import { afterEach, expect, it } from 'vitest'
import { ActivateFlow, EnablePrediction } from '../src/tasks/activate.js'
import { localOrg, records, type Received } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

async function run(Task: typeof ActivateFlow | typeof EnablePrediction, options: object, answer: (soql: string) => object[]) {
  const server = await localOrg(({ soql }: Received) => soql ? records(...answer(soql)) : new Response(null, { status: 204 }))
  close = server.close
  const result = await new Task({ projectDir: '.', org: server.org } as never, options as never).run()
  return { result, updates: server.received.filter(request => request.method === 'PATCH').map(({ path, body }) => [path.split('/').at(-1), body.Metadata]) }
}
const flow = (Id: string, DeveloperName: string, active: number | null, latest: number, NamespacePrefix: string | null = null) =>
  ({ Id, DeveloperName, NamespacePrefix, ActiveVersion: active && { VersionNumber: active }, LatestVersion: { VersionNumber: latest } })

it('activates the latest version, and passes over a flow that has it or does not exist', async () => {
  const flows = [flow('300A', 'Old', 1, 3), flow('300B', 'Done', 2, 2), flow('300C', 'Packaged', null, 1, 'ns'), flow('300D', 'Packaged', null, 1)]
  const { result, updates } = await run(ActivateFlow, { developer_names: 'Old,Done,ns__Packaged,Gone' }, () => flows)
  expect(result).toMatchObject({ success: true, data: { changed: ['Old', 'ns__Packaged'] } })
  expect(updates).toEqual([['300A', { activeVersionNumber: 3 }], ['300C', { activeVersionNumber: 1 }]])
})

it('deactivates a flow with status false', async () => {
  const { updates } = await run(ActivateFlow, { developer_names: ['On', 'Off'], status: false }, () => [flow('300A', 'On', 2, 3), flow('300B', 'Off', null, 1)])
  expect(updates).toEqual([['300A', { activeVersionNumber: 0 }]])
})

it('enables a prediction and keeps the rest of it, but changes nothing when a name is missing', async () => {
  const answer = (soql: string) => soql.includes('Metadata') ? [{ Metadata: { status: 'Draft', priority: 1 } }] : [{ Id: '6gtA', DeveloperName: 'P_v0', NamespacePrefix: null }]
  const enabled = await run(EnablePrediction, { api_names: '%%%NAMESPACE%%%P_v0' }, answer)
  expect(enabled.updates).toEqual([['6gtA', { status: 'Enabled', priority: 1 }]])
  await close()
  const missing = await run(EnablePrediction, { api_names: 'P_v0,Gone' }, answer)
  expect(missing.result.error).toMatchObject({ code: 'PREDICTION_NOT_FOUND', message: 'The org has no prediction Gone.' })
  expect(missing.updates).toEqual([])
})
