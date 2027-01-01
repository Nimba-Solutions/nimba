import { resolve } from 'node:path'
import type { Command } from 'commander'
import { importProject, type ImportResult } from '../import/index.js'
import { createGist } from '../services/github.js'
import { redact } from '../services/redact.js'
import { heading, note, print, printJson, success, table, warn } from './terminal.js'

type Flags = { json?: boolean; gist?: boolean; dryRun?: boolean; overwrite?: boolean; force?: boolean }

export function importCommands(program: Command) {
  program.command('import [folder]').description('Write nimba.yml from the cumulusci.yml in a folder.')
    .option('--json', 'Print the import report as JSON.')
    .option('--gist', 'Share the Markdown report in a secret GitHub gist. Anyone with the link can read it.')
    .option('--dry-run', 'Report what would convert without writing nimba.yml.')
    .option('--overwrite', 'Replace nimba.yml, discarding any edits.')
    .option('--force', 'Alias for --overwrite.')
    .action(async (folder = '.', { json, gist, dryRun, overwrite, force }: Flags) => {
      const result = importProject(resolve(folder), { dryRun, overwrite: overwrite || force })
      if (!json) summary(result, dryRun)
      let gistUrl: string | undefined
      try {
        if (gist) gistUrl = await createGist('Nimba import', 'nimba-import.md', report(result))
      } finally {
        if (json) printJson({ ...result, written: !dryRun, gistUrl })
      }
      if (gistUrl && !json) print(gistUrl)
    })
}

function summary({ file, tasks, flows, incomplete, omissions }: ImportResult, dryRun = false) {
  if (dryRun) heading(`Import preview · ${file}`)
  else success(`Wrote ${file}`)
  table([['Tasks', String(tasks.length)], ['Complete flows', String(flows.length)]])
  if (incomplete.length) warn(`Review incomplete flows before running them · ${incomplete.join(', ')}\nNimba skips commented steps.`)
  for (const { kind, name, reason, fix } of omissions) {
    warn(`${kind} ${name} · ${reason}`)
    note(fix)
  }
}

const literal = (text: string) => redact(text).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>|~!&@#]/g, '\\$&')

function report({ tasks, flows, incomplete, omissions }: ImportResult): string {
  const lines = ['# CumulusCI import', '', '| Item | Count |', '| --- | ---: |',
    `| Tasks | ${tasks.length} |`, `| Complete flows | ${flows.length} |`, `| Incomplete flows | ${incomplete.length} |`]
  if (incomplete.length) lines.push('', 'Review these flows before running them. Commented steps will be skipped.', '', ...incomplete.map(name => '- ' + literal(name)))
  if (omissions.length) lines.push('', '## What needs review')
  for (const { kind, name, reason, fix } of omissions) {
    lines.push('', `### ${kind} ${literal(name)}`, '', literal(reason), '', literal(fix))
  }
  for (const [heading, names] of [['Tasks', tasks], ['Complete flows', flows]] as const) {
    if (names.length) lines.push('', '## ' + heading, '', ...names.map(name => '- ' + literal(name)))
  }
  return lines.join('\n') + '\n'
}
