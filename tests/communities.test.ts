import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, expect, it } from 'vitest'
import { CreateCommunity, CreateNetworkMemberGroups, ListCommunities, PublishCommunity } from '../src/tasks/communities.js'
import { localOrg, records, type Received } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

const refusal = Response.json.bind(null, [{ errorCode: 'INVALID_INPUT', message: 'Not now.' }], { status: 400 })

/** An org that answers each request for a new site with the next of `answers`, and has the site from then on when `appears`. */
async function open({ sites = [] as string[], answers = [{}] as unknown[], appears = true } = {}) {
  const names = [...sites]
  const server = await localOrg(({ method, path, body }: Received) => {
    if (path.endsWith('/publish')) return { message: 'Publishing.', url: 'https://example.com/gap' }
    if (method === 'GET') return { communities: names.map((name, index) => ({ id: `0DB${index}`, name })) }
    const answer = answers.shift()
    if (appears && !(answer instanceof Response)) names.push(body.name)
    return answer
  })
  close = server.close
  return { context: { projectDir: '.', org: server.org, logger: noopLogger } as never, posts: () => server.received.filter(({ method }) => method === 'POST') }
}
const site = { template: 'Help Center', name: 'Support' }

it('creates a site, and asks again after a refusal', async () => {
  const { context, posts } = await open({ answers: [refusal(), {}] })
  expect(await new CreateCommunity(context, { ...site, url_path_prefix: 'help' }).run()).toMatchObject({ success: true, data: { id: '0DB0' } })
  expect(posts().map(({ body }) => body)).toEqual(Array(2).fill({ name: 'Support', description: '', templateName: 'Help Center', urlPathPrefix: 'help' }))
})

it('asks only once when Salesforce does not answer, and looks for the site instead', async () => {
  const lost = await open({ answers: [undefined] })
  expect((await new CreateCommunity(lost.context, site).run()).data).toEqual({ id: '0DB0' })
  expect(lost.posts()).toHaveLength(1)
  await close()
  const missing = await open({ answers: [undefined], appears: false })
  expect((await new CreateCommunity(missing.context, { ...site, timeout: 0 }).run()).error).toMatchObject({ code: 'SITE_NOT_FOUND', message: expect.stringContaining('may still create it') })
  expect(missing.posts()).toHaveLength(1)
})

it('leaves an existing site as it is', async () => {
  const { context, posts } = await open({ sites: ['support'] })
  expect((await new CreateCommunity(context, site).run()).error).toMatchObject({ code: 'SITE_EXISTS' })
  expect((await new CreateCommunity(context, { ...site, skip_existing: true }).run()).data).toEqual({ id: '0DB0' })
  expect(posts()).toEqual([])
})

it('lists the sites, and publishes one by name', async () => {
  const { context, posts } = await open({ sites: ['Shop', 'Support'] })
  expect((await new ListCommunities(context, {}).run()).data).toEqual({ result: ['Shop', 'Support'] })
  expect((await new PublishCommunity(context, { name: 'Support' }).run()).data).toEqual({ url: 'https://example.com/gap' })
  expect((await new PublishCommunity(context, { name: 'Sales' }).run()).error).toMatchObject({ code: 'SITE_NOT_FOUND' })
  expect(posts().map(({ path }) => path)).toEqual([expect.stringMatching(/\/connect\/communities\/0DB1\/publish$/)])
})

it('gives access only to the profiles and permission sets that lack it, and to none when a name is wrong', async () => {
  const { org, received, close: stop } = await localOrg(({ soql, body }) => {
    if (soql?.includes('FROM Network ')) return records({ Id: '0DB1' })
    if (soql?.includes('FROM Profile')) return records({ Id: '00e1', Name: 'Standard User' })
    if (soql?.includes('FROM PermissionSet')) return records({ Id: '0PS1', Label: 'Members' })
    if (soql) return records({ ParentId: '00e1' })
    return body.records.map(() => ({ success: true, id: '0nm1', errors: [] }))
  })
  close = stop
  const run = (permission_set_names: string) =>
    new CreateNetworkMemberGroups({ projectDir: '.', org, logger: noopLogger } as never, { network_name: 'Support', profile_names: 'Standard User', permission_set_names }).run()
  expect((await run('Members,Nobody')).error).toMatchObject({ code: 'PERMISSION_NOT_FOUND', message: expect.stringContaining('Nobody') })
  const written = () => received.filter(({ method }) => method === 'POST').map(({ body }) => body.records)
  expect(written()).toEqual([])
  expect((await run('members')).data).toEqual({ created: 1 })
  expect(written()).toEqual([[expect.objectContaining({ NetworkId: '0DB1', ParentId: '0PS1' })]])
})
