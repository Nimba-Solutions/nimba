import type { Command } from 'commander'
import { library } from '../config.js'
import { NimbaError } from '../errors.js'
import { standardFlows } from '../import/index.js'
import { Project } from '../daemon/sdk.js'
import { flowPage } from './doc.js'
import { prepareFlowOutputs } from './flow-outputs.js'
import { assignStep, flowOptions, type Typed } from './options.js'
import { checkCiTarget, packageApproval } from '../daemon/package-hub.js'
import { fixOptions, runCommand, type FixFlags, type OutputFlags } from './run-output.js'
import { showRun } from './run-display.js'
import { heading, note, print, printJson, runOptions, startDebugging, table, warn } from './terminal.js'

type RunFlags = OutputFlags & FixFlags & { org?: string; option?: Record<string, Typed>; output?: string[]; packageHubId?: string; deleteOrg?: boolean; prompt: boolean; debug?: boolean }

export function flowCommands(program: Command) {
  const flow = program.command('flow').description('Run and inspect flows.')

  flow.command('list').description('List available flows.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const { config, listed } = await Project.load()
      const flows = listed.flows.sort((a, b) => a.localeCompare(b)).map(name => ({ name, description: config.flows[name]!.description }))
      if (json) printJson(flows)
      else {
        heading(`Flows  ·  ${flows.length}`)
        table(flows.map(({ name, description }) => [name, description]))
      }
    })

  flow.command('doc').description('Print the Markdown flow reference.')
    .option('--project', 'only the flows that this project adds or replaces')
    .action(async ({ project: own }: { project?: boolean }) => {
      const project = await Project.load()
      const runner = await project.runner()
      const builtIn: Record<string, unknown> = { ...library.flows, ...standardFlows().flows }
      const names = project.listed.flows.sort().filter(name => sameFlow(project.config.flows[name], builtIn[name]) !== !!own)
      print(flowPage(await Promise.all(names.map(async name => ({ flow: runner.describeFlow(name), steps: (await runner.preflight(name)).steps })))))
    })

  flow.command('info <name>').description('Preview the steps and checks of a flow.')
    .option('--json', 'print the preflight result as JSON')
    .action(async (name: string, { json }: { json?: boolean }) => {
      const runner = await (await Project.load()).runner()
      const result = await runner.preflight(name)
      if (json) return printJson(result)
      heading(`Flow  /  ${name}`)
      const description = runner.describeFlow(name).description
      const rows: [string, string][] = [['Run', `nimba flow run ${name}`]]
      if (description) rows.push(['Description', description])
      table(rows)
      print()
      heading(`Steps  ·  ${result.steps.length}`)
      const labels = { run: '', skip: 'skipped', error: 'blocked', unknown: 'checked at runtime' }
      table(result.steps.map(step => {
        const title = [step.name, step.type === 'flow' && 'flow', labels[step.status]].filter(Boolean).join(' · ')
        return [step.path, '  '.repeat(step.depth) + title]
      }))
      const checks = [...new Set([...result.checks, ...result.steps.flatMap(step => step.checks)])]
        .filter(check => check.triggered)
      if (!checks.length) return
      print()
      heading('Checks')
      table(checks.map(check => [[check.path ?? check.flowName, check.action].join(' · '), check.message]))
    })

  fixOptions(runCommand(flow.command('run <name>'))).description('Run a flow.')
    .option('--package-hub-id <id>', 'approve the built-in CI package build or promotion for this Dev Hub ID')
    .option('--org <name>', 'org name, alias or username')
    .option('-o, --option <task.name=value>', 'set a task option (repeatable)', assignStep)
    .option('--output <alias=step.field>', 'add a package output to the final JSON event (repeatable)', (value: string, values: string[] = []) => [...values, value])
    .option('--delete-org', 'delete the scratch org after success or failure')
    .option('--no-prompt', 'deny requests for confirmation')
    .option('--debug', 'show debug logs and error stacks')
    .action(async (name: string, { fix, analyze, org, option, output, packageHubId, deleteOrg, prompt, quiet, verbose, json, debug }: RunFlags) => {
      if (debug) startDebugging()
      if (output && !json) throw new NimbaError('INVALID_FLOW_OUTPUT', '--output requires --json.')
      const project = await Project.load()
      const target = org ?? project.orgs.default
      checkCiTarget(project, name, target, option)
      if (deleteOrg && (target === undefined || !project.orgs.isScratch(target))) {
        throw new NimbaError('ORG_NOT_OWNED', '--delete-org needs a scratch org that this project creates.')
      }
      const approve = packageHubId !== undefined && packageApproval(project, name, org, packageHubId, option)
      const options = option && await flowOptions(await project.runner(), name, option)
      const select = output && await prepareFlowOutputs(project, name, output)
      try {
        const result = await showRun({ project, analyze, fix: packageHubId ? false : fix, kind: 'flow', name, org, prompt, quiet, verbose, json, select },
          run => project.runFlow(name, options, approve ? approve(run) : run))
        if (!result.success) throw result.error ?? new Error(`${name} failed.`)
      } finally {
        if (deleteOrg) await deleteAfterwards(project, target!)
      }
    })
}

/** The flow has already succeeded or failed, so a failure here is only reported. */
async function deleteAfterwards({ orgs }: Project, name: string) {
  try {
    await orgs.delete(name, runOptions(undefined))
    note(`Deleted ${name}.`)
  } catch (error) {
    warn(`Could not delete ${name}: ${error instanceof Error ? error.message : error}`)
  }
}

const sameFlow = (flow: unknown, builtIn: unknown) => builtIn !== undefined && JSON.stringify(flow) === JSON.stringify(builtIn)
