import { existsSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { connectRemoteProject, startRemoteGateway, type RemoteClient, type RemoteProject } from '@db-lyon/flowkit/daemon'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { OrgName } from '../orgs/definitions.js'
import { redact } from '../services/redact.js'
import { connect } from './client.js'
import { assertRevision } from './revision.js'
import { startFields } from './run.js'

const version = z.string().parse(createRequire(import.meta.url)('../../package.json').version)
const safe = (value: string) => value === redact(value) && !/00D[a-z\d]{12}|\r|\n/i.test(value)
const label = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/).refine(safe)
const profileName = z.string().regex(/^\w[\w-]{0,63}$/)
const selection = { kind: startFields.kind, name: startFields.name.refine(safe), target: label }
const submission = z.strictObject({ ...selection, turnId: z.uuid() })
const common = { project: label, revision: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }
const clientProfile = z.strictObject({ ...common, url: z.string().min(1) })
const hostProfile = z.strictObject({
  ...common, root: z.string().refine(isAbsolute), host: z.string().min(1).default('127.0.0.1'),
  port: z.int().min(0).max(65535),
  peers: z.array(z.strictObject({
    id: label, fingerprint256: z.string().min(1), scopes: z.array(z.enum(['observe', 'start', 'cancel'])).min(1),
  })).min(1),
  allow: z.array(z.strictObject({ ...selection, org: OrgName.max(128) })).min(1),
})

async function privateEntry(path: string, folder: boolean) {
  const info = await lstat(path)
  if (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) throw new Error()
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) throw new Error()
}

// Neither a caller nor a project's manifest can supply a path to credentials.
async function profile<T>(name: string, schema: z.ZodType<T>) {
  try {
    const home = await realpath(homedir())
    const base = join(home, '.nimba', 'remote')
    const directory = join(base, profileName.parse(name))
    for (let path = directory; ; path = dirname(path)) {
      if (existsSync(join(path, '.git'))) throw new Error()
      if (path === dirname(path)) break
    }
    if (!(await lstat(join(home, '.nimba'))).isDirectory()) throw new Error()
    await privateEntry(base, true)
    await privateEntry(directory, true)
    async function file(key: string) {
      const path = join(directory, key)
      await privateEntry(path, false)
      return readFile(path)
    }
    const settings = schema.parse(JSON.parse((await file('profile.json')).toString('utf8')))
    const tls = { ca: await file('ca.pem'), cert: await file('cert.pem'), key: await file('key.pem') }
    return { directory, settings, tls }
  } catch {
    throw new NimbaError('REMOTE_PROFILE', 'Check the named profile and private file permissions under ~/.nimba/remote.')
  }
}

export async function remote(name: string): Promise<RemoteClient> {
  const { settings, tls } = await profile(name, clientProfile)
  const client = connectRemoteProject({ ...settings, tls, version })
  return {
    ...client,
    async start(input) {
      const parsed = submission.safeParse(input)
      if (!parsed.success) throw new NimbaError('REMOTE_RUN', 'Supply a turn UUID, task or flow, name and target.')
      return client.start(parsed.data)
    },
  }
}

export async function serveRemote(name: string) {
  const { directory, settings, tls } = await profile(name, hostProfile)
  const { root, project, revision, allow, peers, host, port } = settings
  await assertRevision(root, revision)
  const local = () => connect(true, root)
  const route: RemoteProject = {
    version,
    client: {
      start: async input => (await local()).start(input),
      get: async id => (await local()).get(id),
      list: async () => (await local()).list(),
      events: async (id, after) => (await local()).events(id, after),
      cancel: async id => (await local()).cancel(id),
    },
    async revision() {
      await assertRevision(root, revision)
      return revision
    },
    prepare({ kind, name, target }) {
      const matches = allow.filter(rule => rule.kind === kind && rule.name === name && rule.target === target)
      if (matches.length !== 1) throw new Error()
      return { kind, name, org: matches[0]!.org, remoteRevision: revision }
    },
  }
  return startRemoteGateway({ directory, tls, host, port, peers: peers.map(peer => ({ ...peer, project })), projects: { [project]: route } })
}
