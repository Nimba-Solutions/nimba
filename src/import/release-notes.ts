import type { Section } from '../github/notes.js'
import { isValues, type Values } from './cumulusci.js'

const kinds: Record<string, Section['kind']> = {
  'cumulusci.tasks.release_notes.parser.GithubLinesParser': 'lines',
  'cumulusci.tasks.release_notes.parser.GithubIssuesParser': 'issues',
  'cumulusci.tasks.release_notes.parser.InstallLinkParser': 'install',
}

/** The release note sections of a cumulusci.yml, as nimba.yml writes them. An entry without a class keeps the kind it replaces. */
export function releaseNotes({ parsers, ...rest }: Values): Values {
  if (!isValues(parsers)) return rest
  return { ...rest, parsers: Object.fromEntries(Object.entries(parsers).map(([order, parser]) => [order, section(parser)])) }
}

function section(parser: unknown): Values {
  const { class_path: classPath, ...rest } = isValues(parser) ? parser : {}
  if (classPath === undefined) return rest
  if (classPath === null) return { ...rest, kind: null }
  const kind = kinds[String(classPath)]
  if (!kind) throw new Error(`Nimba has no release notes parser ${String(classPath)}`)
  return { ...rest, kind }
}
