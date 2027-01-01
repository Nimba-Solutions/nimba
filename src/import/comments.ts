import yaml from 'js-yaml'
import type { Omission } from './convert.js'
import { isValues, type CciConfig, type Values } from './cumulusci.js'

function location({ kind, name }: Omission): string[] {
  if (kind === 'section') return [name]
  if (kind === 'project') return ['project', ...name.split('.')]
  if (kind === 'org') return ['orgs', 'scratch', name]
  return [kind + 's', name]
}

const dump = (value: Values) => yaml.dump(value, { lineWidth: -1, noRefs: true })
const comment = (text: string) => text.replace(/^(.+)$/gm, '# $1')

function taskNote({ reason, fix }: Omission): string {
  // Keep the explanation commented even when the whole task block is uncommented.
  const line = (text: string) => text.replace(/\s+/g, ' ').trim()
  return `## This task was *not* imported into Nimba.\n## Reason: ${line(reason)}\n## Fix: ${line(fix)}\n`
}

/** Follow the project's key order. Generated defaults come after the keys it supplied. */
export function importYaml(own: CciConfig, output: Values, omissions: Omission[], comments: Map<string, Values>): string {
  const flows: Values = { ...own.flows }
  const active = isValues(output.flows) ? output.flows : {}
  const paths = omissions.filter(({ kind, name }) => kind !== 'flow' || !Object.hasOwn(active, name)).map(location)
  for (const [name, omitted] of comments) {
    const flow = active[name]
    if (!isValues(flow) || !isValues(flow.steps)) continue
    // The converter may have renumbered fractional CumulusCI steps or inherited steps from a standard flow.
    flows[name] = { ...flow, steps: { ...flow.steps, ...omitted } }
    for (const number of Object.keys(omitted)) paths.push(['flows', name, 'steps', number])
  }
  const tasks = new Map(omissions.filter(item => item.kind === 'task').map(item => [item.name, item]))
  return mapping({ ...own, ...Object.keys(flows).length && { flows } }, output, paths, (parent, key) => {
    const task = parent === own.tasks && tasks.get(key)
    return task ? taskNote(task) : ''
  })
}

function byKey(own: Values, paths: string[][]) {
  const children = new Map<string, string[][]>()
  for (const [key, ...rest] of paths) {
    if (key === undefined || !Object.hasOwn(own, key)) continue
    const group = children.get(key) ?? []
    group.push(rest)
    children.set(key, group)
  }
  return children
}

function mapping(own: Values, output: Values, paths: string[][], note: (parent: Values, key: string) => string): string {
  const children = byKey(own, paths)
  let text = ''
  for (const key of new Set([...Object.keys(own), ...Object.keys(output)])) {
    let group = children.get(key)
    const original = own[key]
    const active = Object.hasOwn(output, key)
    const value = output[key]
    if (group?.some(path => !path.length) && isValues(original) && isValues(value)) {
      group = missingKeys(original, value)
      if (!group.length) group = undefined
    }
    if (group && group.every(path => path.length) && isValues(original)) {
      if (!active || !isValues(value)) {
        const keys = new Set(group.map(([first]) => first))
        const entries = Object.entries(original).filter(([name]) => keys.has(name))
        text += comment(dump({ [key]: Object.fromEntries(entries) }))
      } else {
        const header = dump({ [key]: {} }).replace(/ \{\}\n$/, '\n')
        text += Object.keys(value).length ? header : comment(header)
        text += mapping(original, value, group, note).replace(/^(.+)$/gm, '  $1')
      }
      continue
    }
    if (group) text += (active ? '' : note(own, key)) + comment(dump({ [key]: original }))
    if (active) text += dump({ [key]: value })
  }
  return text
}

/** A partially converted definition needs only the missing fields beside their siblings. */
function missingKeys(own: Values, active: Values): string[][] {
  return Object.entries(own).flatMap(([key, value]) => {
    if (!Object.hasOwn(active, key)) return [[key]]
    const converted = active[key]
    if (!isValues(value) || !isValues(converted)) return []
    return missingKeys(value, converted).map(path => [key, ...path])
  })
}
