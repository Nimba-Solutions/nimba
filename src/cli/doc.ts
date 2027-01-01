import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FlowDescription, OptionSpec, PreflightStep, TaskDescription } from '@db-lyon/flowkit'
import { print, success } from './terminal.js'

/** Reference pages in Markdown. */
export function taskPage(tasks: TaskDescription[]): string {
  return page('Tasks', tasks.map(task => {
    const { name, description, class_path: classPath, options_schema: specs = {}, options } = task
    const rows = Object.entries(specs).map(([option, spec]) => `| \`${option}\` | ${spec.required ? 'yes' : ''} | ${cell(configured(options[option]))} | ${cell(spec.description ?? '')} |`)
    return section(name, description, `Class: \`${classPath}\``, `\`\`\`bash\n${commandFor(task)}\n\`\`\``,
      rows.length ? ['| Option | Required | Value | Description |', '|---|---|---|---|', ...rows].join('\n') : undefined)
  }))
}

export function flowPage(flows: { flow: FlowDescription; steps: PreflightStep[] }[]): string {
  return page('Flows', flows.map(({ flow, steps }) => section(flow.name, flow.description, `\`\`\`bash\nnimba flow run ${flow.name}\n\`\`\``, stepList(steps))))
}

export const stepList = (steps: PreflightStep[]) =>
  steps.map(({ depth, path, name, type, status }) => `${'  '.repeat(depth)}- ${path}: ${type} \`${name}\`${status === 'skip' ? ' (skipped)' : ''}`).join('\n')

/** Print a page, or write it to a file in the docs folder. */
export function publishPage(page: string, file: string | undefined): void {
  if (file === undefined) return print(page)
  const path = join('docs', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, page + '\n')
  success(`Wrote ${path}`)
}

/** A command that runs the task, with the options it cannot do without. */
export const commandFor = ({ name, options_schema: specs = {}, options }: TaskDescription) =>
  [`nimba task run ${name}`, ...Object.entries(specs).filter(([option, spec]) => spec.required && options[option] === undefined).map(([option]) => `-o ${option}=<value>`)].join(' ')

export const configured = (value: unknown) => value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value)

/** An option in one line: what it is for, its type, and the value that a run starts with. */
export function aboutOption(spec: OptionSpec, value: unknown): string {
  const type = [spec.type ?? []].flat().join(' or ')
  const details = [type, spec.required && 'required', value !== undefined && `value = ${value === '' ? '""' : configured(value)}`]
  return [details.filter(Boolean).join(' · '), spec.description].filter(Boolean).join('\n')
}

const page = (title: string, sections: string[]) => [`# ${title}`, ...sections].join('\n\n')
const section = (name: string, ...parts: (string | undefined)[]) => [`## ${name}`, ...parts.filter(Boolean)].join('\n\n')
const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ')
