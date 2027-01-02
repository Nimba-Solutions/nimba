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
  if (result.scope === 'flow-checks') {
    heading('Flows scanned · ' + result.scanned + '   Findings · ' + result.total)
    if (result.items.length) table(result.items.map(f => [
      [f.status === 'current' ? '' : f.status, f.severity, f.rule].filter(Boolean).join(' · '),
      f.path + ':' + f.line + ' · ' + f.element + '\n' + f.message,
    ]))
    return
  }
  if (result.scope === 'impacted-tests' || result.scope === 'coupling-hotspots') {
    const { fallback, skipped, unsupported } = result.coverage
    if (fallback.length) warn('Partially parsed files · ' + fallback.length)
    if (skipped) warn('Files skipped by safety checks · ' + skipped)
    if (Object.keys(unsupported).length) warn('Unindexed metadata · ' + Object.keys(unsupported).join(', '))
    if (result.scope === 'impacted-tests') {
      if (result.changes) {
        const { components, removed, unsupported, warnings, base } = result.changes
        heading('Changes since ' + base.slice(0, 10))
        for (const path of removed) warn('Removed · ' + path)
        for (const path of unsupported) warn('Unindexed · ' + path)
        for (const message of warnings) warn(message)
        for (const path of components) print('Review · ' + path)
        if (!components.length && !removed.length && !unsupported.length && !warnings.length) return print('No metadata changes found.')
      }
      if (!result.total) return print('No static path to an Apex test found. Dynamic callers may still exercise these components.')
      heading('Apex tests · ' + result.total)
      table(result.items.map(item => [item.name + (item.possible ? ' (possible)' : ''),
        item.chain.map(step => [step.operation, step.object, step.possible ? '⇢' : '→', step.to,
          step.path + ':' + step.line].filter(Boolean).join(' ')).join('\n') || 'Selected test']))
    } else {
      if (!result.total) return print('No connected components match these filters.')
      heading('Coupling · ' + result.total + ' connected components')
      table(result.items.map(item => {
        const count = (n: number, possible: number) => String(n) + (possible ? ' (' + possible + ' possible)' : '')
        return [item.name, [item.type, item.package, 'score ' + item.score].join(' · ') +
          '\nCallers ' + count(item.dependents, item.possibleDependents) + ' · Prerequisites ' +
          count(item.dependencies, item.possibleDependencies) + '\nDirect links · ' + item.incoming + ' in · ' + item.outgoing + ' out']
      }))
    }
    return
  }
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

type Selection = { name: string } | { query: string } | { cycles: true } | { history: string } | { tests: string[] } | { hotspots: true } | { base: string }

async function run(key: Selection, { json, limit, depth, ...flags }: Flags) {
  const request = metadataRequest.parse({ ...key, ...flags, ...limit && { limit: Number(limit) }, ...depth && { depth: Number(depth) } })
  const result = await invoke<Exclude<MetadataResult, { scope: 'dependencies' }>>(process.cwd(), { kind: 'metadata', request }, runOptions(flags.org))
  if (json) return printJson(result)
  render(result)
  if (result.truncated) warn('More matches exist. Narrow the search or increase --limit.')
}

export function metadataCommands(program: Command) {
  const group = program.command('metadata').description('Search Salesforce metadata and trace references.')
  dependencyCommand(group)
  group.command('check-flows').description('Check Flow execution paths, access and portability.')
    .option('--since <revision>', 'Show new findings first. Requires permission to run Git.')
    .option('--offset <count>', 'Skip this many findings.')
    .option('--fail-on <scope>', 'Exit with an error for all findings or only new findings (all or new).')
    .option('--limit <count>', 'Return up to 100 results. Defaults to 10.')
    .option('--json', 'Print JSON.')
    .action(async ({ since, failOn, json, limit, offset }) => {
      if (failOn !== undefined && failOn !== 'all' && failOn !== 'new') throw new Error('Choose --fail-on all or --fail-on new.')
      if (failOn === 'new' && !since) throw new Error('Specify --since <revision> to identify new findings.')
      const request = metadataRequest.parse({ checkFlows: true, since, ...limit && { limit: Number(limit) }, ...offset && { offset: Number(offset) } })
      const result = await invoke<MetadataResult>(process.cwd(), { kind: 'metadata', request }, runOptions(undefined))
      if (result.scope !== 'flow-checks') throw new Error('Unexpected Flow check response.')
      if (json) printJson(result)
      else {
        render(result)
        if (result.truncated) print('Next page · --offset ' + (result.offset + result.items.length))
      }
      if (failOn === 'all' && result.total || failOn === 'new' && result.introduced) process.exitCode = 1
    })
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
  const tests = group.command('tests <components...>').description('Trace changed components back to Apex tests.')
    .action((tests: string[], flags: Flags) => run({ tests }, flags))
  const hotspots = group.command('hotspots').description('Rank components by transitive callers multiplied by prerequisites.')
    .action((flags: Flags) => run({ hotspots: true }, flags))
  const changes = group.command('changes <base>').description('Compare a local Git revision with the worktree and trace related Apex tests.')
    .action((base: string, flags: Flags) => run({ base }, flags))
  for (const cmd of [tests, hotspots, changes]) cmd.option('--depth <levels>', 'Limit paths to 1–10 levels. Defaults to all levels.')
  for (const cmd of [search, impact, history, tests, hotspots]) cmd
    .option('--type <type>', 'Filter by Metadata API type.')
    .option('--package <name>', 'Select the owning package.')
  for (const cmd of [search, impact, history, cycles, tests, hotspots, changes]) cmd
    .option('--limit <count>', 'Return up to 100 results. Defaults to 10.')
    .option('--json', 'Print JSON.')
}
