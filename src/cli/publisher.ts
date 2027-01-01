import { existsSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import type { Command } from 'commander'
import { Project } from '../daemon/sdk.js'
import type { Signals } from '../publisher/install-run.js'
import { isNamed } from '../publisher/release.js'
import { installRelease, settleStep } from '../daemon/sdk.js'
import { redact } from '../services/redact.js'
import { orgUsername } from './org-output.js'
import { RunOutput } from './run-output.js'
import { logger, print, runOptions, success, table, warn } from './terminal.js'

export function publisherCommands(program: Command) {
  const publisher = program.command('publisher').description('Publish and install flow releases.')

  publisher.command('publish <flow>').description('Freeze a flow and its files as a release.')
    .requiredOption('--version <version>', 'the version of the release')
    .requiredOption('--out <folder>', 'a new folder for the release')
    .action(async (name: string, { version, out }: { version: string; out: string }) => {
      const { steps, digest } = await (await Project.load()).publish(name, version, out, logger)
      success(`Published ${name} · ${version}`)
      table([['Steps', String(steps.length)], ['Folder', out], ['Digest', digest]])
      const unnamed = steps.filter(step => !isNamed(step))
      if (unnamed.length) warn(`Set ui_options.name before adding this release to Nimba Publisher.\n${unnamed.map(step => `${step.path}  ${step.name}`).join('\n')}`)
    })

  publisher.command('install <folder>').description('Install a release or resume installation.')
    .requiredOption('--org <name>', 'the org: its name in this project, or its alias or username')
    .option('--skip <step...>', 'leave out optional steps, by path, such as 3 or 2/1')
    .action(install)

  publisher.command('settle <folder> <step>').description('Record the outcome of an interrupted step.')
    .requiredOption('--org <name>', 'the org: its name in this project, or its alias or username')
    .requiredOption('--reason <text>', 'what you found in the org')
    .option('--done', 'the step finished; without this, it runs again')
    .action(async (folder: string, step: string, { org, reason, done = false }: { org: string; reason: string; done?: boolean }) => {
      await settleStep(folder, { org: await username(org), step, reason, done })
      success(`Step ${step} · ${done ? 'marked complete' : 'will run again when you resume'}`)
    })
}

/** A release needs no project, but a project's names for its orgs work in its folder. */
async function username(org: string) {
  if (!existsSync('nimba.yml')) return org
  const project = await Project.load()
  return orgUsername(project, project.orgs, org)
}

async function install(folder: string, { org, skip }: { org: string; skip?: string[] }) {
  const target = await username(org)
  const run = runOptions(org)
  const output = new RunOutput({})
  const name = `Install in ${redact(stripVTControlCharacters(org))}`
  const counts = { done: 0, skipped: 0, failed: 0, ignored: 0 }
  const started = Date.now()
  let installed = false
  output.emit({ event: 'run.start', project: 'Nimba Publisher', kind: 'flow', name })
  try {
    const result = await installRelease(folder, {
      ...run, org: target, leaveOut: skip, logger: output.logger, onStep: showSteps(output, counts),
      confirm: identity => {
        output.beforePrompt()
        return run.confirm!(identity)
      },
    })
    if (result.state === 'interrupted') {
      throw new Error(`${result.message}\nVerify the step in the org. Add --done if complete, then resume installation.\nnimba publisher settle "${folder}" ${result.step} --org ${org} --reason "<outcome>"`)
    }
    if (result.state === 'failed') throw new Error(result.message)
    installed = true
  } finally {
    output.emit({ event: 'run.end', name, success: installed, durationMs: Date.now() - started, counts })
  }
  if (!process.stdout.isTTY) print('Installed.')
}

function showSteps(output: RunOutput, counts: { done: number; failed: number; ignored: number }): Signals['onStep'] {
  let start: number | undefined
  const outcomes = new Map<string, keyof typeof counts>()
  return (path, title, state) => {
    const step = { path, name: redact(stripVTControlCharacters(title)), kind: 'task', depth: 0 } as const
    if (state === 'started') {
      start = Date.now()
      output.emit({ event: 'step.start', ...step })
      output.focus(step)
      return
    }
    const previous = outcomes.get(path)
    if (previous) counts[previous]--
    counts[state]++
    outcomes.set(path, state)
    output.emit({ event: 'step.end', ...step, status: state, durationMs: start === undefined ? 0 : Date.now() - start })
    output.focus()
    start = undefined
  }
}
