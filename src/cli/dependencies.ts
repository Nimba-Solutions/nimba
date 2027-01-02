import { open, writeFile } from 'node:fs/promises'
import type { Command } from 'commander'
import { invoke } from '../daemon/client.js'
import { NimbaError } from '../errors.js'
import { metadataRequest } from '../grounding/query.js'
import { orgLabel, type DependencyReport } from '../grounding/report.js'
import { heading, print, printJson, runOptions, success, table, warn } from './terminal.js'

type Flags = {
  depth?: string; direction?: 'uses' | 'used-by' | 'both'; type?: string; package?: string; plan?: boolean
  json?: boolean; html?: string; manifest?: string; org?: string; bulk?: string
}

function scope({ comparison, coverage, bulk, plan }: DependencyReport) {
  for (const state of ['not-visible', 'unknown', 'present'] as const) {
    const items = plan?.prerequisites?.filter(item => item.state === state)
    if (!items?.length) continue
    heading('Destination · ' + state.replace('-', ' ') + ' · ' + items.length)
    table(items.map(item => [item.type + ' ' + item.name, item.path + ':' + item.line +
      (!item.action ? '' : '\n' + item.action)]))
  }
  if (bulk) {
    heading('Bulk export · Matching references · ' + bulk.references.length)
    if (bulk.references.length) table(bulk.references.map(({ from, to }) => [orgLabel(from), '→ ' + orgLabel(to)]))
    for (const warning of bulk.warnings) warn(warning)
  }
  if (coverage) {
    const gaps = Object.entries(coverage.unsupported).map(([type, count]) => type + ' × ' + count)
    if (gaps.length) warn('Unindexed metadata files · ' + gaps.join(', '))
    if (coverage.skipped) warn('Skipped by file safety checks · ' + coverage.skipped)
    for (const path of coverage.fallback) warn('Partial parse · ' + path)
  }
  if (comparison) {
    heading('Org comparison · Starting components checked · ' + comparison.checked.length)
    for (const [label, group] of [['Both', comparison.matched], ['Local only', comparison.sourceOnly],
      ['Org only', comparison.orgOnly], ['Inactive Flow versions', comparison.inactive]] as const) {
      if (!group.length) continue
      heading(label + ' · ' + group.length)
      table(group.map(({ from, to }) => [orgLabel(from), '→ ' + orgLabel(to)]))
    }
    for (const warning of comparison.warnings) warn(warning)
  }
}

function display({ nodes, edges, plan }: DependencyReport) {
  const labels = new Map(nodes.map(n => [n.id, n.name + ' [' + n.package + ']']))
  heading('Components · ' + nodes.length + '   References · ' + edges.length)
  if (plan) {
    const sections = { Move: plan.move, 'Keep shared': plan.shared, 'Other packages': plan.external,
      Consumers: plan.consumers, Access: plan.access, 'User interface': plan.ui }
    for (const [title, group] of Object.entries(sections)) {
      if (!group.length) continue
      heading(title + ' · ' + group.length)
      for (const id of group) print(labels.get(id))
    }
    for (const issue of plan.blockers) warn(issue)
    if (!plan.blockers.length) print('Draft boundary. Verify the package in a fresh scratch org.')
    return
  }
  if (!edges.length) return print('No matching static references in the indexed source.')
  table(edges.map(edge => {
    const target = edge.to ? labels.get(edge.to) : edge.reference + ' (' + edge.resolution + ')'
    return [labels.get(edge.from) + ' → ' + target, [edge.kind, edge.role, edge.path + ':' + edge.line].filter(Boolean).join(' · ')]
  }))
}

async function save(file: string, content: string) {
  try {
    await writeFile(file, content, { flag: 'wx', mode: 0o600 })
  } catch {
    throw new NimbaError('METADATA_OUTPUT', 'Choose a new filename in a writable directory. Could not create ' + file + '.')
  }
}

async function readExport(path: string) {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 24 * 1024 * 1024) {
      throw new NimbaError('METADATA_BULK_LIMIT', 'Select a CSV file of at most 24 MiB.')
    }
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new NimbaError('METADATA_BULK_CSV', 'The CSV changed while reading. Retry the import.')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))
  } finally { await handle.close() }
}

async function run(components: string[], { depth, html, manifest, json, plan, bulk, ...options }: Flags) {
  if (bulk && options.org) throw new NimbaError('METADATA_SCOPE', 'Choose either --org or --bulk for a dependency comparison.')
  const request = metadataRequest.parse({ components, ...options, plan: !!(plan || manifest),
    ...depth !== undefined && { depth: Number(depth) } })
  const result = await invoke<DependencyReport>(process.cwd(), { kind: 'metadata', request }, runOptions(options.org))
  if (bulk) {
    const { bulkDependencies } = await import('../grounding/org-bulk.js')
    const seeds = result.nodes.filter(n => result.seeds.includes(n.id))
    result.bulk = await bulkDependencies(await readExport(bulk), seeds, options.direction ?? 'both')
    if (Buffer.byteLength(JSON.stringify(result)) > 6 * 1024 * 1024) {
      throw new NimbaError('METADATA_SIZE', 'Select fewer components to keep the combined report under 6 MiB.')
    }
  }
  if (html) await save(html, (await import('./dependency-view.js')).dependencyView(result))
  if (manifest && result.plan) await save(manifest, result.plan.manifest)
  if (json) return printJson(result)
  scope(result)
  display(result)
  if (html) success('Dependency map · ' + html)
  if (manifest) success('Draft manifest · ' + manifest)
}

export function dependencyCommand(group: Command) {
  group.command('dependencies <components...>').description('Trace API names, project files or folders ending in /.')
    .option('--bulk <csv>', 'Read references from a Salesforce Bulk API dependency export. Omit --org.')
    .option('--org <alias>', 'Compare direct dependencies with an existing org using the Salesforce beta API for evaluation.')
    .option('--package <name>', 'Select starting components in one package.')
    .option('--type <type>', 'Select starting components of one metadata type.')
    .option('--direction <direction>', 'Trace uses, used-by or both. Defaults to both.')
    .option('--depth <levels>', 'Trace up to 10 levels in each direction. Defaults to one.')
    .option('--plan', 'Preview a package extraction across all levels.')
    .option('--manifest <file>', 'Write the extraction plan’s draft package.xml to a new file.')
    .option('--html <file>', 'Save an interactive offline map to a new file.')
    .option('--json', 'Print the full dependency report.')
    .action(run)
}
