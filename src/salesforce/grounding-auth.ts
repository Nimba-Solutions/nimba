import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { hide } from '../services/redact.js'
import type { OrgIdentity } from './requests.js'

const limit = 64 * 1024
const bearer = z.string().min(6).max(limit).regex(/^[\x21-\x7e]+$/)
const credentials = z.object({ access_token: bearer })
const orgId = z.string().regex(/^00D[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/)
const user = z.object({ organization_id: orgId, preferred_username: z.string().min(1) })
const domain = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?:sandbox|scratch|develop|trailblaze|sfdctest))?\.my\.salesforce\.com\/?$/i

function outside(root: string, path: string) {
  const part = relative(root, path)
  return isAbsolute(part) || part === '..' || part.startsWith('..' + sep)
}

async function checkout(directory: string) {
  const root = await realpath(directory)
  for (let dir = root; ; dir = dirname(dir)) {
    const git = await lstat(join(dir, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (git) return dir
    if (dirname(dir) === dir) return root
  }
}

function privateFile(stat: Stats) {
  return stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit &&
    (!process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600))
}

/** Read only the access token. OAuth exports can contain other credentials and private user data. */
export async function readGroundingToken(directory: string, path: string): Promise<string> {
  try {
    if (!isAbsolute(path) || process.platform === 'win32' && (/^[\\/]{2}/.test(path) || path.slice(2).includes(':'))) throw new Error()
    const root = await checkout(directory)
    const local = resolve(path)
    if (!outside(root, local) || !outside(resolve(directory), local)) throw new Error()
    const file = await lstat(local)
    if (!privateFile(file)) throw new Error()
    const target = await realpath(local)
    if (!outside(root, target)) throw new Error()
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat()
      if (!privateFile(stat) || stat.dev !== file.dev || stat.ino !== file.ino || stat.size !== file.size) throw new Error()
      const bytes = Buffer.alloc(stat.size + 1)
      const { bytesRead } = await handle.read(bytes)
      if (bytesRead !== stat.size) throw new Error()
      const { access_token } = credentials.parse(JSON.parse(bytes.toString('utf8', 0, bytesRead)))
      hide(access_token)
      return access_token
    } finally { await handle.close() }
  } catch {
    throw new NimbaError('GROUNDING_CREDENTIALS', 'Run nimba action config --oauth and save a private JSON file containing access_token at that path. On Unix, set permissions to 0600.')
  }
}

/** Bind the dedicated MCP grant to the Salesforce CLI identity before sending metadata queries. */
export async function verifyGroundingUser(identity: OrgIdentity, instanceUrl: string, token: string,
  request: (url: URL, init: RequestInit) => Promise<Response>): Promise<void> {
  if (!domain.test(instanceUrl)) throw new NimbaError('GROUNDING_DOMAIN', 'Connect to Salesforce using the org’s HTTPS My Domain URL.')
  let account
  try {
    const url = new URL('/services/oauth2/userinfo', instanceUrl)
    const response = await request(url, {
      method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + bearer.parse(token), Accept: 'application/json' },
    })
    if (!response.ok || response.redirected) throw new Error()
    account = user.parse(await response.json())
  } catch {
    throw new NimbaError('GROUNDING_AUTH', 'Could not verify the Metadata Grounding login. Check the access token and OpenID profile access.')
  }
  const length = Math.min(identity.orgId.length, account.organization_id.length)
  if (!orgId.safeParse(identity.orgId).success || account.organization_id.slice(0, length) !== identity.orgId.slice(0, length) ||
    account.preferred_username !== identity.username) {
    throw new NimbaError('GROUNDING_IDENTITY', 'Authorize Metadata Grounding as the same user in the selected Salesforce org.')
  }
}
