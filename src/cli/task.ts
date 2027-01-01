import type { Command } from 'commander'
import { library } from '../config.js'
import { Project } from '../daemon/sdk.js'
import { aboutOption, commandFor, publishPage, taskPage } from './doc.js'
import { assign, taskOptions, type Typed } from './options.js'
import { fixOptions, runCommand, type FixFlags, type OutputFlags } from './run-output.js'
import { showRun } from './run-display.js'
import { heading, print, printJson, startDebugging, table } from './terminal.js'

type RunFlags = OutputFlags & FixFlags & { org?: string; option?: Typed; prompt: boolean; debug?: boolean; debugBefore?: boolean; debugAfter?: boolean }

export function taskCommands(program: Command) {
  const task = program.command('task').description('Run and inspect tasks.')

  task.command('list').description('List available tasks.')
    .option('--json', 'print JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const tasks = await describeTasks()
      if (json) printJson(tasks.map(({ name, group, description }) => ({ name, group, description })))
      else {
        heading(`Tasks  ·  ${tasks.length}`)
        table(tasks.map(({ name, description }) => [name, description]))
      }
    })

  task.command('doc').description('Print the Markdown task reference.')
    .option('--project', 'only the tasks that this project adds')
    .option('--write', 'write it to docs/nimba_tasks.md, or docs/project_tasks.md with --project')
    .action(async ({ project, write }: { project?: boolean; write?: boolean }) => {
      const tasks = (await describeTasks()).filter(({ name }) => Object.hasOwn(library.tasks, name) !== !!project)
      publishPage(taskPage(tasks), write ? `${project ? 'project' : 'nimba'}_tasks.md` : undefined)
    })

  task.command('info <name>').description('Show task details and options.')
    .option('--json', 'print JSON')
    .action(async (name: string, { json }: { json?: boolean }) => {
      const about = await (await (await Project.load()).runner()).describeTask(name)
      if (json) return printJson(about)
      heading(`Task  /  ${name}`)
      const rows: [string, string][] = [['Class', about.class_path], ['Run', commandFor(about)]]
      if (about.description) rows.push(['Description', about.description])
      table(rows)
      const options = Object.entries(about.options_schema ?? {})
      if (!options.length) return
      print()
      heading(`Options  ·  ${options.length}`)
      table(options.map(([option, spec]) => [option, aboutOption(spec, about.options[option])]))
    })

  fixOptions(runCommand(task.command('run <name>'))).description('Run a task.')
    .option('--org <name>', 'org name, alias or username')
    .option('-o, --option <name=value>', 'set a task option (repeatable)', assign)
    .option('--no-prompt', 'deny requests for confirmation')
    .option('--debug', 'show debug logs and error stacks')
    .option('--debug-before', 'wait for a Node.js debugger before the task starts')
    .option('--debug-after', 'wait for a Node.js debugger when the task has ended')
    .action(async (name: string, { fix, analyze, org, option, prompt, quiet, verbose, json, debug, debugBefore, debugAfter }: RunFlags) => {
      if (debug) startDebugging()
      const project = await Project.load()
      const options = option && await taskOptions(await project.runner(), name, option)
      if (debugBefore) await stopInDebugger()
      const result = await showRun({ project, analyze, fix, kind: 'task', name, org, prompt, quiet, verbose, json }, run => project.runTask(name, options, run))
      if (debugAfter) await stopInDebugger()
      if (!result.success) throw result.error ?? new Error(`${name} failed.`)
      if (!json && result.data) printJson(result.data)
    })
}

async function describeTasks() {
  const project = await Project.load()
  const runner = await project.runner()
  return Promise.all(project.listed.tasks.sort().map(name => runner.describeTask(name)))
}

/** Node.js prints the address that a debugger, such as the one in an editor, connects to. */
async function stopInDebugger() {
  const inspector = await import('node:inspector')
  if (!inspector.url()) inspector.open(0)
  inspector.waitForDebugger()
  debugger
}
