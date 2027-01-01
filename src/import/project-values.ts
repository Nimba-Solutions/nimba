import { lookup } from '../conditions/evaluate.js'
import { isValues, type Values } from './cumulusci.js'

/**
 * Put the settings of a source's own project in place of each `${project.x}` and `project_config.project__x`,
 * because a run looks both up in the project that uses the source. A `tasks.x()` in a condition gets the name of the
 * source for the same reason. `branch` is the source's own branch: null when it has none, and undefined to leave the
 * question to the run.
 */
export function withOwnProject<T>(value: T, { name: source, project, branch }: { name: string; project: Values; branch: string | null | undefined }): T {
  const fill = (item: unknown, key?: string): unknown => {
    if (Array.isArray(item)) return item.map(entry => fill(entry))
    if (isValues(item)) return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, fill(entry, name)]))
    if (typeof item !== 'string') return item
    return key === 'when' ? fillCondition(item) : fillText(item)
  }
  const read = (path: string) => lookup(project, path.split('.')) ?? undefined
  const fillText = (text: string): unknown => {
    const whole = /^\$\{project\.([^}]+)\}$/.exec(text)?.[1]
    if (whole) return read(whole)
    return text.replace(/\$\{project\.([^}]+)\}/g, (_, path: string) => {
      const found = read(path)
      return typeof found === 'object' ? JSON.stringify(found) : String(found ?? '')
    })
  }
  const fillCondition = (when: string) => when.replace(/\bproject_config\.(repo_branch|project((?:__\w+)+))\b/g, (field, name: string, path?: string) => {
    if (name === 'repo_branch' && branch === undefined) return field
    // A condition that names an unknown object is refused, which is right for a value that a condition cannot hold.
    return literal(name === 'repo_branch' ? branch : lookup(project, path!.slice(2).split('__'))) ?? field.replace('project_config', 'source_config')
  }).replace(/\btasks\.(?=[\w.:-]+\s*\()/g, `tasks.${source}:`)
  return fill(value) as T
}

/** A value as a condition writes it, or undefined for one that it cannot write. */
function literal(value: unknown): string | undefined {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return value >= 0 ? String(value) : undefined
  if (Array.isArray(value)) {
    const items = value.map(literal)
    return items.includes(undefined) ? undefined : `[${items.join(', ')}]`
  }
  if (typeof value !== 'string' || value.includes('\\')) return undefined
  return !value.includes("'") ? `'${value}'` : !value.includes('"') ? `"${value}"` : undefined
}
