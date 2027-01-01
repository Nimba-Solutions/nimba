import { resolversOf, standardResolutions } from '../github/resolution.js'
import { isValues, type Values } from './cumulusci.js'

/**
 * What a cumulusci.yml says about resolving dependencies, as nimba.yml says it. CumulusCI adds a project's list to the
 * standard strategy of the same name, and nimba.yml replaces that strategy, so this writes the outcome.
 * Throws if a name stands for no strategy, or a strategy names a resolver that does not exist.
 */
export function dependencyResolutions({ dependency_resolutions: own }: Values): Values | undefined {
  if (!isValues(own)) return undefined
  const { resolution_strategies: given, ...names } = withoutNulls(own)
  const standard: Record<string, unknown[]> = standardResolutions.resolution_strategies
  const strategies = Object.fromEntries(Object.entries(isValues(given) ? withoutNulls(given) : {}).map(([name, resolvers]) =>
    [name, Object.hasOwn(standard, name) && Array.isArray(resolvers) ? [...standard[name]!, ...resolvers] : resolvers]))
  const resolutions = { ...names, ...Object.keys(strategies).length && { resolution_strategies: strategies } }
  for (const name of [...Object.keys(names), ...Object.keys(strategies)]) resolversOf(name, resolutions)
  return resolutions
}

/** In CumulusCI, null changes nothing. */
const withoutNulls = (values: Values): Values => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null))
