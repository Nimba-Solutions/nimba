import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SourceDefinition } from '@db-lyon/flowkit'
import { resolversOf, type Resolver } from '../github/resolution.js'
import type { Omission } from './convert.js'
import { isValues, stepsOf, type CciConfig, type Values } from './cumulusci.js'
import { dependencyResolutions } from './resolutions.js'

const pins = ['commit', 'ref', 'branch', 'tag', 'release'] as const
/**
 * How flowkit finds what each resolver finds. A strategy counts by its first one that can apply, because the later ones
 * are for a repository without releases. The resolvers that look at commit statuses have no equivalent in flowkit.
 */
const equivalents: Partial<Record<Resolver, { release?: 'latest' | 'latest_beta' }>> = { latest_release: { release: 'latest' }, latest_beta: { release: 'latest_beta' }, unmanaged: {} }

/** The repositories and folders that a cumulusci.yml takes tasks and flows from, as nimba.yml names them. */
export function convertSources(own: CciConfig, directory: string, omissions: Omission[]): Record<string, SourceDefinition> {
  const sources: Record<string, SourceDefinition> = {}
  const versionBy = (strategy: string) => {
    try {
      // A source has no tag when it names a strategy.
      return equivalents[resolversOf(strategy, dependencyResolutions(own.project ?? {})).find(resolver => resolver !== 'tag')!]
    } catch {
      return undefined
    }
  }
  for (const [name, given] of Object.entries(isValues(own.sources) ? own.sources : {})) {
    const leaveOut = (reason: string, fix: string) => { omissions.push({ kind: 'source', name, reason, fix }) }
    const spec = isValues(given) ? given : {}
    if (!/^[\w-]+$/.test(name) || name === 'host') leaveOut('its name is not one that Nimba allows', 'Give it a name of letters, digits, _ and -, and use that name in the steps.')
    else if (typeof spec.path === 'string') {
      // A folder is there to look at. A repository is not, and one that a cumulusci.yml names has a cumulusci.yml.
      sources[name] = { path: spec.path, ...!existsSync(join(resolve(directory, spec.path), 'nimba.yml')) && { manifest: 'cumulusci.yml' } }
    } else if (typeof spec.github === 'string') {
      const source = gitHubSource(spec.github, spec, versionBy, leaveOut)
      if (source) sources[name] = { ...source, manifest: 'cumulusci.yml' }
    } else leaveOut('it names no github repository and no path', 'Add it to sources in nimba.yml.')
    if (sources[name] && spec.allow_remote_code) leaveOut('Nimba does not run its Python tasks', 'Nothing, unless a step uses one.')
  }
  return sources
}

type Version = Partial<Record<typeof pins[number], string>>

function gitHubSource(address: string, spec: Values, versionBy: (strategy: string) => Version | undefined, leaveOut: (reason: string, fix: string) => void): SourceDefinition | undefined {
  const github = address.replace(/^git@([^:/]+):/, 'https://$1/').replace(/\.git$/, '')
  const [pin, ...others] = pins.filter(key => spec[key])
  if (others.length || (pin && spec.resolution_strategy)) {
    leaveOut('it names its version in more than one way', 'Add it to sources in nimba.yml with one of branch, tag, commit, ref and release.')
    return undefined
  }
  const strategy = String(spec.resolution_strategy || 'production')
  const found = pin ? { [pin]: String(spec[pin]) } : versionBy(strategy)
  if (!found) leaveOut(`Nimba has no resolution strategy ${strategy} for a source, so it uses the latest release`, 'Set a branch or a tag instead, if you need another version.')
  const version: Version = found ?? { release: 'latest' }
  if (version.release && !/^https:\/\/github\.com\//i.test(github)) {
    leaveOut('Nimba finds the releases of repositories on github.com only, so it uses the default branch', 'Set a branch, tag or commit instead, if you need another version.')
    return { github }
  }
  if (version.commit && !/^[0-9a-f]{40}$/i.test(version.commit)) {
    leaveOut('its commit is not a full one', 'Add it to sources in nimba.yml with all 40 characters of the commit.')
    return undefined
  }
  return { github, ...version } as SourceDefinition
}

/** Where flowkit got a source. The pin reads like `release latest`. */
export type Origin = { kind: 'git'; url: string; pin?: string } | { kind: 'path' | 'local' | 'host'; path: string }

/** Whether a source is the same version of the same repository as `origin`. */
export function isOrigin(source: SourceDefinition, origin: Origin): boolean {
  if (origin.kind !== 'git') return false
  const { url, pin } = origin
  const plain = (address: string) => address.replace(/^[\w-]+\/[\w.-]+$/, 'https://github.com/$&').replace(/\.git$/, '').toLowerCase()
  const key = pins.find(key => source[key])
  return !!source.github && plain(source.github) === plain(url) && pin === (key ? `${key} ${source[key]}` : 'default branch')
}

/** The names of the sources that a task or a flow uses. CumulusCI does not fetch the others. */
export const usedSources = ({ flows }: CciConfig): Set<string> => new Set(Object.values(flows ?? {}).flatMap(stepsOf)
  .flatMap(([, { task = '', flow = '' }]) => [task, flow]).filter(name => name.includes(':')).map(name => name.slice(0, name.indexOf(':'))))
