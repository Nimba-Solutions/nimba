import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inspectClient, projectClients, type ClientId } from '@db-lyon/flowkit/clients'
import type { FileChange } from '@db-lyon/flowkit/onboarding'
import { NimbaError } from '../../errors.js'

export const ids = Object.keys(projectClients) as ClientId[]
export type Access = 'owner' | 'plan'
const paths = () => ({
  codex: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
  claude: join(homedir(), '.claude.json'),
  cursor: join(homedir(), '.cursor', 'mcp.json'),
  vscode: join(process.platform === 'darwin' ? join(homedir(), 'Library/Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || join(homedir(), 'AppData/Roaming')
      : process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Code/User/mcp.json'),
})

export function read(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.size > 2_000_000) throw new NimbaError('INVALID_SETUP_FILE', 'Expected a regular configuration file under 2 MB.')
  return readFileSync(file, 'utf8')
}

function inspect(id: ClientId, text: string | null, access: Access) {
  const args = access === 'plan' ? ['mcp', '--access', 'plan'] : ['mcp']
  return inspectClient(id, text, { name: 'nimba', command: 'nimba', args })
}

function registration(id: ClientId, text: string | null) {
  const owner = inspect(id, text, 'owner')
  if (owner.state === 'conflict') {
    const plan = inspect(id, text, 'plan')
    if (plan.state !== 'conflict') return { ...plan, access: 'plan' as const }
  }
  return { ...owner, access: 'owner' as const }
}

export function clients(root: string) {
  return ids.map(id => {
    const { label, path } = projectClients[id]
    const local = join(root, path)
    const personal = paths()[id]
    const detected = existsSync(local) || existsSync(personal) || existsSync(join(root, '.' + id)) || existsSync(join(homedir(), '.' + id))
    const base = { id, label, path, detected }
    try {
      const project = registration(id, read(local))
      const user = registration(id, read(personal))
      const state = user.state === 'absent' ? project.state : project.state !== 'absent' ? 'duplicate'
        : ['managed', 'existing'].includes(user.state) ? 'personal' : user.state
      const salesforce = [...user.aliases, ...project.aliases].some(name => /salesforce|^sf$|sf-mcp/i.test(name))
      const access = state === 'personal' ? user.access : state === 'existing' || state === 'managed' ? project.access : undefined
      return { ...base, state, salesforce, access }
    } catch {
      return { ...base, state: 'invalid', salesforce: false, access: undefined }
    }
  })
}

export function configure(root: string, selected: ClientId[], access: Access | undefined, remove: boolean): FileChange[] {
  const changes: FileChange[] = []
  for (const { id, path, state, label, access: registered } of clients(root)) {
    if (!selected.includes(id)) continue
    if (['invalid','duplicate','conflict'].includes(state))
      throw new NimbaError('CLIENT_CONFLICT', 'Review the ' + label + ' project and user MCP entries before proceeding.')
    const before = read(join(root, path))
    const current = registration(id, before)
    if (state === 'existing' || state === 'personal') {
      if (access && !remove && access !== registered) throw new NimbaError('CLIENT_CONFLICT', 'Review the existing ' + label + ' access mode.')
      continue
    }
    let after = before
    if (state === 'managed' && (remove || access && access !== current.access)) after = current.change(true)
    if (!remove && (state === 'absent' || after !== before)) after = inspect(id, after, access ?? 'plan').change(false)
    if (after !== before) changes.push({ path, before, after })
  }
  return changes
}
