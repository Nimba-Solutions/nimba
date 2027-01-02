import type { Command } from 'commander'
import { dependencyCommand } from './dependencies.js'
import { invoke } from '../daemon/client.js'
import { metadataRequest, type MetadataItem, type MetadataResult } from '../grounding/query.js'
import { heading, print, printJson, runOptions, table, warn } from './terminal.js'

type Flags = { json?: boolean; org?: string; depth?: string; limit?: string }

function summary(item: MetadataItem): [string, string] {
  const { orgField, package: owner, label, dataType, via, ambiguous } = item
  const event = item.activation
  const reason = event ? `${event.operation} ${event.object} may fire ${via}`
    : via && (ambiguous ? 'possible use of ' : 'uses ') + via
  const details = [item.type, owner, label, dataType, reason]
  if (item.rankScore !== undefined) details.push('score ' + item.rankScore.toFixed(3))
  if (item.references) {
    for (const [direction, group] of Object.entries(item.references)) {
      if (!group.total) continue
      const title = direction === 'uses' ? 'Uses' : 'Used by'
      details.push(title + ' (' + group.total + ') ' + group.examples.map(entry =>
        entry.name + (entry.ambiguous ? '?' : '') + ' [' + entry.package + ']').join(', '))
    }
  }
  if (orgField === null) details.push('not visible in org')
  if (orgField) details.push(owner ? 'org · ' + orgField.label + ' · ' + orgField.dataType : 'org only')
  return [item.name, [details.filter(Boolean).join(' · '), ...item.paths.map(path => path === event?.path ? path + ':' + event.line : path), item.description].filter(Boolean).join('\n')]
}

function render(result: Exclude<MetadataResult, { scope: 'dependencies' }>) {
  if (result.scope === 'package-cycles') {
    if (!result.cycles.length) return print('No package cycles found in declared dependencies or resolved references.')
    for (const { packages, edges } of result.cycles) {
      heading(packages.join(' · '))
      table(edges.map(edge => [edge.from + ' → ' + edge.to, edge.kind + ' · ' + edge.reference + '\n' + edge.path]))
    }
    return
  }
  if (result.scope === 'git-history') {
    if (!result.commits.length) return print('No commits found for the current source paths.')
    table(result.commits.map(commit => [commit.id.slice(0, 10), commit.date.slice(0, 10) + ' · ' + commit.subject]))
    return
  }
  if (result.target) heading('Potential references to ' + result.target.name + ' · ' + result.target.package)
  else if (result.org) heading('Project and visible fields in ' + result.org)
  if (result.items.length) table(result.items.map(summary))
  else print(result.target ? 'No static references found.' : 'No matching metadata found.')
}

async function run(key: { name: string } | { query: string } | { cycles: true } | { history: string }, { json, limit, depth, ...flags }: Flags) {
  const request = metadataRequest.parse({ ...key, ...flags, ...limit && { limit: Number(limit) }, ...depth && { depth: Number(depth) } })
  const result = await invoke<Exclude<MetadataResult, { scope: 'dependencies' }>>(process.cwd(), { kind: 'metadata', request }, runOptions(flags.org))
  if (json) return printJson(result)
  render(result)
  if (result.truncated) warn('More matches exist. Narrow the search or increase --limit.')
}

export function metadataCommands(program: Command) {
  const group = program.command('metadata').description('Search Salesforce metadata and trace references.')
  dependencyCommand(group)
  const search = group.command('search <query>').description('Find components in saved project files.')
    .option('--context', 'Show direct references for the first three matches. A question mark indicates an ambiguous name.')
    .option('--semantic', 'Combine keyword and context matches with local Ollama embeddings.')
    .option('--object <name>', 'Search fields of one object.')
    .option('--org <alias>', 'Include visible org fields for --object.')
    .action((query: string, flags: Flags) => run({ query }, flags))
  const impact = group.command('impact <name>').description('Find possible uses of a component in local source.')
    .option('--depth <levels>', 'Follow up to 10 levels of references. Defaults to one.')
    .action((name: string, flags: Flags) => run({ name }, flags))
  const history = group.command('history <name>').description('Show Git commits touching the current source paths.')
    .action((history: string, flags: Flags) => run({ history }, flags))
  const cycles = group.command('cycles').description('Find circular package dependencies and show the references behind them.')
    .action((flags: Flags) => run({ cycles: true }, flags))
  for (const cmd of [search, impact, history]) cmd
    .option('--type <type>', 'Filter by Metadata API type.')
    .option('--package <name>', 'Select the owning package.')
  for (const cmd of [search, impact, history, cycles]) cmd
    .option('--limit <count>', 'Return up to 100 results. Defaults to 10.')
    .option('--json', 'Print JSON.')
}
