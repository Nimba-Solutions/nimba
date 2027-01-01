import { mkdir, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import { NimbaError } from '../src/errors.js'
import type { Release } from '../src/publisher/release.js'
import { addRelease } from './catalog.js'
import type { Database, Queryable } from './database.js'
import { readBody, type Answer } from './http.js'
import { countAttempt, networkOf } from './limits.js'
import { listRecords, readRecord, removeRecord, setRecord, type Row } from './records.js'
import { keepRelease } from './release-folders.js'
import { random, sha256 } from './sessions.js'
import { readMetrics } from './upkeep.js'

/** Make a token for the admin API. This is the only time that it can be read. */
export async function addToken(db: Queryable, name: string, days: number): Promise<string> {
  const token = `nimba_${random()}`
  const { rowCount } = await db.query(
    'insert into api_tokens (name, token_hash, expires_at) values ($1, $2, now() + make_interval(days => $3)) on conflict do nothing', [name, sha256(token), days])
  if (!rowCount) throw new NimbaError('TOKEN_EXISTS', `There is a token named ${name}. Remove it first with nimba-publisher remove tokens/${name}.`)
  return token
}

/** The name of the token that a request carries, if it still works. */
async function tokenOf(db: Queryable, request: IncomingMessage): Promise<string | undefined> {
  const [, token] = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '') ?? []
  if (!token) return undefined
  return (await db.query<{ name: string }>('select name from api_tokens where token_hash = $1 and expires_at > now()', [sha256(token)])).rows[0]?.name
}

const refusal = (status: number, error: string, message: string): Answer => ({ status, data: { error, message } })

/** Answer a request to `/admin/...`. It has the same records as the commands. */
export async function administer(db: Database, request: IncomingMessage, url: URL, address: string, releasesDir: string | undefined): Promise<Answer> {
  const name = await tokenOf(db, request)
  if (!name) {
    const allowed = await countAttempt(db, 'wrong-token', await networkOf(db, address))
    return allowed ? refusal(401, 'UNAUTHORIZED', 'Send a token that works, as Authorization: Bearer <token>.') : tooMany
  }
  if (!await countAttempt(db, 'admin-api', name)) return tooMany
  const path = url.pathname.slice('/admin/'.length).split('/').map(decodeURIComponent).join('/')
  const query = Object.fromEntries(url.searchParams)
  try {
    if (request.method === 'GET') {
      if (path === 'metrics') return { file: await readMetrics(db), type: 'text/plain; version=0.0.4' }
      return { status: 200, data: path === 'site' || path.includes('/') ? await readRecord(db, path) : await listRecords(db, path, query) }
    }
    if (request.method === 'PATCH') return { status: 200, data: await setRecord(db, path, await readJson(request)) }
    if (request.method === 'DELETE') {
      await removeRecord(db, path)
      return { status: 200, data: {} }
    }
    if (request.method === 'POST' && path === 'releases') {
      if (!releasesDir) throw new NimbaError('NO_UPLOADS', 'This site takes no uploads, because RELEASES_DIR is not set.')
      const { digest, version } = await receiveRelease(db, releasesDir, await readBody(request, largestRelease), query)
      return { status: 201, data: { digest, version } }
    }
    return refusal(405, 'NOT_SUPPORTED', `${request.method} ${path} is not supported.`)
  } catch (error) {
    if (!(error instanceof NimbaError)) throw error
    return refusal(error.code === 'RECORD_NOT_FOUND' ? 404 : 400, error.code, error.message)
  }
}

const tooMany = refusal(429, 'TOO_MANY_REQUESTS', 'Try again in 10 minutes.')
const largestRelease = 200_000_000

async function readJson(request: IncomingMessage): Promise<Row> {
  // A picture of 1 MB is larger as text.
  const body = (await readBody(request, 3_000_000)).toString('utf8')
  try {
    const value: unknown = JSON.parse(body)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Row
  } catch { /* The next line says it. */ }
  throw new NimbaError('INVALID_FIELDS', 'Send a JSON object.')
}

/** Save an uploaded release folder, and offer it. */
async function receiveRelease(db: Database, releasesDir: string, bytes: Buffer, { product, plan, beta, listed }: Record<string, string>): Promise<Release> {
  if (!product) throw new NimbaError('INVALID_FIELDS', 'Name the product, as in /admin/releases?product=volunteer-app.')
  const folder = await keepRelease(releasesDir, incoming => unzip(bytes, incoming))
  return addRelease(db, product, folder, { plan, beta: beta === 'true', listed: listed !== 'false' })
}

async function unzip(bytes: Buffer, folder: string) {
  const zip = await JSZip.loadAsync(bytes).catch(() => { throw new NimbaError('RELEASE_INVALID', 'Send the release folder as a zip file.') })
  for (const file of Object.values(zip.files)) {
    if (file.dir) continue
    const name = file.unsafeOriginalName ?? file.name
    if (/[\\:]|(^|\/)\.\.?(\/|$)|^\//.test(name)) throw new NimbaError('RELEASE_INVALID', `The zip file has an unsafe path: ${name}.`)
    await mkdir(dirname(join(folder, name)), { recursive: true })
    await writeFile(join(folder, name), await file.async('nodebuffer'))
  }
}
