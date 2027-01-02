import type { Command } from 'commander'
import { invoke } from '../daemon/client.js'
import { metadataRequest, type MetadataItem, type MetadataResult } from '../grounding/query.js'
import { heading, print, printJson, runOptions, table, warn } from './terminal.js'

type Flags = { json?: boolean; org?: string; depth?: string; limit?: string }

function summary(item: MetadataItem): [string, string] {
  const { orgField, package: owner, label, dataType, via, ambiguous } = item
  const details = [item.type, owner, label, dataType, via && (ambiguous ? 'possible use of ' : 'uses ') + via]
  if (orgField === null) details.push('not visible in org')
  if (orgField) details.push(owner ? 'org · ' + orgField.label + ' · ' + orgField.dataType : 'org only')
  return [item.name, [details.filter(Boolean).join(' · '), ...item.paths, item.description].filter(Boolean).join('\n')]
}

async function run(key: { name: string } | { query: string }, { json, limit, depth, ...flags }: Flags) {
  const request = metadataRequest.parse({ ...key, ...flags, ...limit && { limit: Number(limit) }, ...depth && { depth: Number(depth) } })
  const result = await invoke<MetadataResult>(process.cwd(), { kind: 'metadata', request }, runOptions(flags.org))
  if (json) return printJson(result)
  if (result.target) {
    heading('Potential references to ' + result.target.name + ' · ' + result.target.package)
  } else if (result.org) heading('Project and visible fields in ' + result.org)
  if (result.items.length) table(result.items.map(summary))
  else print(result.target ? 'No static references found.' : 'No matching metadata found.')
  if (result.truncated) warn('More matches exist. Narrow the search or increase --limit.')
}

export function metadataCommands(program: Command) {
  const group = program.command('metadata').description('Search Salesforce metadata and trace references.')
  const search = group.command('search <query>').description('Find components in saved project files.')
    .option('--object <name>', 'Search fields of one object.')
    .option('--org <alias>', 'Include visible org fields for --object.')
    .action((query: string, flags: Flags) => run({ query }, flags))
  const impact = group.command('impact <name>').description('Find possible uses of a component in local source.')
    .option('--depth <levels>', 'Follow up to 10 levels of references. Defaults to one.')
    .action((name: string, flags: Flags) => run({ name }, flags))
  for (const cmd of [search, impact]) cmd
    .option('--type <type>', 'Filter by Metadata API type.')
    .option('--package <name>', 'Select the owning package.')
    .option('--limit <count>', 'Return up to 100 results. Defaults to 10.')
    .option('--json', 'Print JSON.')
}
