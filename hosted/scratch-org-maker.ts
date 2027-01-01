import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Connection } from '@salesforce/core'
import { noopLogger } from '@db-lyon/flowkit'
import { NimbaError } from '../src/errors.js'
import { deployPackage, inTemporaryFolder } from '../src/metadata/metadata-api.js'
import { buildOrg } from '../src/packages/build-org.js'
import type { Org } from '../src/salesforce/org.js'
import type { ScratchShape } from '../src/salesforce/scratch-definition.js'
import { quote } from '../src/salesforce/soql.js'
import { saveConnection, type Vault } from './connections.js'
import type { Database, Queryable } from './database.js'
import { requestInstall } from './installs.js'
import { readPreflight, requestPreflight } from './preflights.js'
import { myDomain, signupApp } from './salesforce.js'
import { sha256 } from './sessions.js'

type ScratchOrg = {
  id: string; release_digest: string; purpose: 'visit' | 'test'; email: string | null; agreement: string | null; product_agreement: string | null
  status: 'requested' | 'creating' | 'ready' | 'deleting'; request_id: string | null; org_id: string | null; connection_id: string | null
  connection_org: string | null; install_id: string | null; install_status: string | null; sent_at: Date | null; definition: ScratchShape; days: number
}

/** Take one org that this site is making, installing in or deleting, and do the next thing for it. False when there is none to look at. */
export async function advanceScratchOrg(db: Database, vault: Vault, openHub: () => Promise<Connection>): Promise<boolean> {
  const { rows: [org] } = await db.query<ScratchOrg>(`
    with next as (
      select id from scratch_orgs where (status in ('requested', 'creating', 'deleting') or status = 'ready' and installs) and (claimed_until is null or claimed_until <= now())
      order by claimed_until nulls first, requested_at limit 1 for update skip locked),
    claimed as (update scratch_orgs set claimed_until = now() + interval '30 minutes' from next where scratch_orgs.id = next.id returning scratch_orgs.*)
    select s.id, s.release_digest, purpose, email, s.agreement, p.agreement as product_agreement, s.status, request_id, s.org_id, s.connection_id, c.org_id as connection_org,
      install_id, i.status as install_status, sent_at, scratch_definition as definition, case purpose when 'test' then 1 else scratch_days end as days
    from claimed s join releases r on digest = s.release_digest join plans l on l.product = r.product and l.slug = r.plan join products p on p.slug = r.product
      left join org_connections c on c.id = s.connection_id left join installs i on i.id = install_id`)
  if (!org) return false
  // What is wrong with the Dev Hub's sign-in is for the operator.
  const hub = () => openHub().catch((error: unknown) => {
    if (!(error instanceof NimbaError)) throw error
    console.error(`The Dev Hub is not available for the scratch org ${org.id}.`, error)
    throw notMade()
  })
  let wait = 5
  try {
    if (org.status === 'requested') await create(db, org, await hub())
    else if (org.status === 'creating') await finish(db, vault, org, await hub())
    else if (org.status === 'deleting') await remove(db, org, await hub())
    else await install(db, org)
  } catch (error) {
    if (error instanceof NimbaError) await fail(db, org, error.message)
    else {
      // The Dev Hub may not answer for a while. What was sent is found again by the org's ID.
      console.error(`The scratch org ${org.id} has to wait.`, error)
      wait = 30
    }
  }
  await db.query('update scratch_orgs set claimed_until = now() + make_interval(secs => $2) where id = $1', [org.id, wait])
  return true
}

const infoFields = 'Id, Status, ErrorCode, ScratchOrg, SignupUsername, LoginUrl, AuthCode, ExpirationDate, Description'
type ScratchOrgInfo = {
  Id: string; Status: string; ErrorCode: string | null; ScratchOrg: string | null; SignupUsername: string | null
  LoginUrl: string | null; AuthCode: string | null; ExpirationDate: string | null; Description: string | null
}

/** What this site decides for every org. A definition cannot change it. */
const decided = ['adminEmail', 'description', 'durationDays', 'username', 'connectedAppConsumerKey', 'connectedAppCallbackUrl', 'settings', 'objectSettings']

/** Ask the Dev Hub for the org. The time is saved first, because an answer that is lost does not say whether Salesforce has the request. */
async function create(db: Queryable, { id, email, definition, days }: ScratchOrg, hub: Connection) {
  const app = signupApp({ loginUrl: () => '', clientId: '', redirectUri: '' })
  const fields = Object.entries(definition).filter(([name, value]) => /^\w+$/.test(name) && !decided.includes(name) && value !== null)
    .map(([name, value]) => [name[0]!.toUpperCase() + name.slice(1), Array.isArray(value) ? value.join(';') : value])
  await db.query("update scratch_orgs set status = 'creating', sent_at = now() where id = $1", [id])
  const request: Record<string, unknown> = {
    ...Object.fromEntries(fields), ...email && { AdminEmail: email }, Description: id, DurationDays: days,
    ConnectedAppConsumerKey: app.clientId, ConnectedAppCallbackUrl: app.redirectUri,
  }
  const result = await hub.sobject('ScratchOrgInfo').create(request).catch((error: Error & { errorCode?: string }) => {
    if (!error.errorCode) throw error
    console.error(`The Dev Hub refused the scratch org ${id}.`, error.message)
    throw notMade()
  })
  if (result.success) await db.query('update scratch_orgs set request_id = $2 where id = $1', [id, result.id])
}

const notMade = () => new NimbaError('SCRATCH_ORG_FAILED', 'Salesforce did not create the org. Try again later.')

/** Once Salesforce has made the org: sign in to it, apply its settings, and give it to the visitor. */
async function finish(db: Database, vault: Vault, org: ScratchOrg, hub: Connection) {
  const info = await findRequest(hub, org)
  if (!info) {
    // Salesforce lists a request as soon as it has accepted it.
    if (Date.now() - org.sent_at!.getTime() > 5 * 60_000) throw notMade()
    return
  }
  if (info.Status === 'New' || info.Status === 'Creating') return
  if (info.Status !== 'Active' || !info.ScratchOrg) {
    console.error(`Salesforce did not create the scratch org ${org.id}: ${info.ErrorCode ?? info.Status}.`)
    throw notMade()
  }
  await db.query('update scratch_orgs set org_id = $2, request_id = $3 where id = $1', [org.id, info.ScratchOrg, info.Id])
  const login = myDomain(info.LoginUrl ?? '')
  if (!login || !info.AuthCode) throw new Error('Salesforce made the org and sent no way to sign in.')
  await saveConnection(db, vault, 'signup', { login, code: info.AuthCode }, async (client, connectionId, created) => {
    await applySettings(created, org.definition)
    if (org.email) await sendLogin(created)
    await client.query("update scratch_orgs set status = 'ready', email = null, connection_id = $2, expires_at = $3::date where id = $1", [org.id, connectionId, info.ExpirationDate])
    await client.query('update sessions set connection_id = $2, expires_at = least(ends_at, $3::date) where scratch_org = $1', [org.id, connectionId, info.ExpirationDate])
  }).catch((error: unknown) => {
    // The code works once, so there is no second try.
    console.error(`The scratch org ${org.id} is made, and this site cannot use it.`, error)
    throw new NimbaError('SCRATCH_ORG_UNFINISHED', 'Salesforce created the org, but this site could not set it up. Try again later.')
  })
}

/** Make Salesforce send the visitor the username and a link to set a password. No login passes through this site. */
async function sendLogin({ connection }: Org) {
  const { success, compileProblem, exceptionMessage } = await connection.tooling.executeAnonymous('System.resetPassword(UserInfo.getUserId(), true);')
  if (!success) throw new Error(compileProblem ?? exceptionMessage ?? 'Salesforce did not send the login.')
}

/** Salesforce cannot filter by description, so this reads what was asked for since. */
async function findRequest(hub: Connection, { id, request_id: requestId, sent_at: sentAt }: ScratchOrg): Promise<ScratchOrgInfo | undefined> {
  const which = requestId ? `Id = ${quote(requestId)}` : `CreatedDate >= ${new Date(sentAt!.getTime() - 10 * 60_000).toISOString()}`
  const { records } = await hub.query<ScratchOrgInfo>(`SELECT ${infoFields} FROM ScratchOrgInfo WHERE ${which}`, { autoFetch: true, maxFetch: Infinity })
  return records.find(({ Description }) => Description === id)
}

async function applySettings(org: Org, definition: ScratchShape) {
  const { settings } = await buildOrg(definition, org.connection.getApiVersion())
  if (!settings) return
  await inTemporaryFolder(async folder => {
    for (const [path, bytes] of settings) {
      await mkdir(dirname(join(folder, path)), { recursive: true })
      await writeFile(join(folder, path), bytes)
    }
    await deployPackage(org, folder, noopLogger)
  })
}

/** Run the checks and then the install. A visitor takes over when a check has something to say, and a test ends with the install. */
async function install(db: Database, { id, purpose, release_digest: digest, connection_id: connectionId, connection_org: orgId, install_id: started, install_status: status, agreement: terms, product_agreement: agreement }: ScratchOrg) {
  const over = () => db.query('update scratch_orgs set installs = false where id = $1', [id])
  if (started) {
    if (status === 'active') return
    // A test org has served its purpose, also when a step is waiting for a person.
    if (status === 'waiting') await db.query("update installs set status = 'failed', finished_at = now() where id = $1 and status = 'waiting'", [started])
    await db.query("update scratch_orgs set status = 'deleting' where id = $1", [id])
    return
  }
  if (!connectionId || !orgId) return over()
  await requestPreflight(db, digest, connectionId)
  const checks = await readPreflight(db, digest, connectionId)
  if (!checks) throw new NimbaError('NOT_ALLOWED', 'This release cannot be installed in a scratch org.')
  if (!checks.findings) return
  const installId = await requestInstall(db, digest, { id: connectionId, org_id: orgId },
    { check: checks.id, warned: purpose === 'test', ...agreement && terms?.endsWith(agreement) && { agreed: sha256(agreement).toString('hex') } })
  if (installId) await db.query('update scratch_orgs set install_id = $2, installs = $3 where id = $1', [id, installId, purpose === 'test'])
  else if (purpose === 'visit') await over()
  else throw new NimbaError('CHECKS_FAILED', checks.findings.filter(finding => finding.action === 'error').map(finding => finding.message).join('\n'))
}

/** Give up on an org, and delete it if Salesforce has made it. */
const fail = async (db: Queryable, { id }: ScratchOrg, message: string) => {
  await db.query("update scratch_orgs set status = case when org_id is null then 'failed' else 'deleting' end, message = coalesce(message, $2), email = null where id = $1", [id, message])
  await db.query('update sessions set error = $2 where scratch_org = $1', [id, message])
}

async function remove(db: Queryable, { id, org_id: orgId }: ScratchOrg, hub: Connection) {
  const { records } = await hub.query<{ Id: string }>(`SELECT Id FROM ActiveScratchOrg WHERE ScratchOrg = ${quote(orgId!.slice(0, 15))}`)
  for (const { Id } of records) await hub.sobject('ActiveScratchOrg').destroy(Id)
  await db.query("update scratch_orgs set status = 'deleted' where id = $1", [id])
}
