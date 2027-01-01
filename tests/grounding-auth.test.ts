import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readGroundingToken, verifyGroundingUser } from '../src/salesforce/grounding-auth.js'
import type { OrgIdentity } from '../src/salesforce/requests.js'
import { redact } from '../src/services/redact.js'

const token = 'test.mcp-access-token'
const identity: OrgIdentity = { kind: 'scratch', orgId: '00D000000000001', username: 'test@example.invalid' }
const account = { organization_id: identity.orgId + 'EAA', preferred_username: identity.username }
const instance = 'https://example.scratch.my.salesforce.com'
const json = JSON.stringify({ access_token: token, refresh_token: 'another-secret', instance_url: 'https://invalid.example' })

describe('dedicated Metadata Grounding credentials', () => {
  let folder: string
  let file: string
  let project: string
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'grounding-auth-'))
    project = join(folder, 'repo', 'project')
    await mkdir(project, { recursive: true })
    await mkdir(join(folder, 'repo', '.git'))
    file = join(folder, 'oauth.json')
    await writeFile(file, json, { mode: 0o600 })
  })
  afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

  it('reads and registers only the dedicated bearer for redaction', async () => {
    expect(await readGroundingToken(project, file)).toBe(token)
    expect(redact(token)).toBe('[hidden]')
  })

  it('rejects credentials stored anywhere in the checkout, including through a directory link', async () => {
    const local = join(folder, 'repo', 'credentials.json')
    await writeFile(local, json, { mode: 0o600 })
    const alias = join(folder, 'alias')
    await symlink(join(folder, 'repo'), alias, 'junction')
    for (const path of [local, join(alias, 'credentials.json'), 'oauth.json', folder]) {
      await expect(readGroundingToken(project, path)).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
    }
  })

  it('rejects multiple links to the same credential', async () => {
    await link(file, join(project, 'copy'))
    await expect(readGroundingToken(project, file)).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
  })

  it.skipIf(process.platform === 'win32')('refuses symlinks and non-private permissions', async () => {
    const alias = join(folder, 'alias')
    await symlink(file, alias)
    await expect(readGroundingToken(project, alias)).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
    await chmod(file, 0o640)
    await expect(readGroundingToken(project, file)).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
  })

  it('keeps invalid file contents and paths out of errors', async () => {
    for (const text of ['{' + token, '{"refresh_token":"secret"}', JSON.stringify({ access_token: token + '\nInjected' }), 'x'.repeat(65537)]) {
      await writeFile(file, text)
      const result = readGroundingToken(project, file)
      await expect(result).rejects.toMatchObject({ code: 'GROUNDING_CREDENTIALS' })
      await expect(result).rejects.not.toThrow(/oauth.json|mcp-access-token|secret|Injected/)
    }
  })
})

describe('Metadata Grounding identity', () => {
  it.each(['example.scratch', 'example--qa.sandbox', 'example.develop', 'example'])('uses only UserInfo on %s', async prefix => {
    const base = 'https://' + prefix + '.my.salesforce.com'
    const request = vi.fn(async () => Response.json(account))
    await verifyGroundingUser(identity, base + '/', token, request)
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL(base + '/services/oauth2/userinfo'), {
      method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    })
  })

  it('sends nothing to arbitrary endpoints or on a malformed token', async () => {
    const request = vi.fn()
    for (const address of ['http://example.my.salesforce.com', 'https://my.salesforce.com', 'https://login.salesforce.com',
      'https://example.my.salesforce.com@invalid.example', 'https://x@example.my.salesforce.com', instance + '.invalid',
      instance + ':443', instance + '/other', instance + '/?#', instance + '/..', 'https://127.0.0.1']) {
      await expect(verifyGroundingUser(identity, address, token, request)).rejects.toMatchObject({ code: 'GROUNDING_DOMAIN' })
    }
    await expect(verifyGroundingUser(identity, instance, token + '\r\n', request)).rejects.toMatchObject({ code: 'GROUNDING_AUTH' })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects the wrong org or user even when the email matches', async () => {
    for (const result of [{ ...account, preferred_username: 'someone@example.invalid', email: identity.username },
      { ...account, organization_id: '00D000000000002' }]) {
      await expect(verifyGroundingUser(identity, instance, token, async () => Response.json(result)))
        .rejects.toMatchObject({ code: 'GROUNDING_IDENTITY' })
    }
    await expect(verifyGroundingUser({ ...identity, orgId: identity.orgId + 'AAA' }, instance, token, async () => Response.json(account)))
      .rejects.toMatchObject({ code: 'GROUNDING_IDENTITY' })
  })

  it('never repeats a bearer, upstream message or user data on failure', async () => {
    for (const request of [
      async () => { throw new Error('Denied ' + token) },
      async () => Response.json({ ...account, token }, { status: 401 }),
      async () => Response.redirect('https://example.invalid'),
      async () => Response.json({ organization_id: identity.orgId, email: identity.username }),
      async () => new Response(token),
    ]) {
      const result = verifyGroundingUser(identity, instance, token, request)
      await expect(result).rejects.toMatchObject({ code: 'GROUNDING_AUTH' })
      await expect(result).rejects.not.toThrow(/Denied|mcp-access-token|example.invalid/)
    }
  })
})
