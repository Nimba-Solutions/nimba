import type { Command } from 'commander'
import { fetchSources } from '../config.js'
import { heading, success, table } from './terminal.js'

export function sourceCommands(program: Command) {
  const source = program.command('source').description('Manage repositories listed in nimba.yml.')

  source.command('install').description('Fetch each repository at its locked commit.').action(() => fetchAndList('frozen'))

  source.command('update').description('Trust and lock the latest commits for local execution.')
    .action(() => fetchAndList('refresh'))
}

async function fetchAndList(lock: 'frozen' | 'refresh') {
  const sources = await fetchSources(lock)
  if (!sources.length) return heading('No sources configured')
  success(lock === 'frozen' ? 'Installed locked sources' : 'Updated source locks')
  table(sources.map(({ name, origin, commit }) => [name, origin.kind === 'git' ? `${origin.url} ${commit}` : origin.path]))
}
