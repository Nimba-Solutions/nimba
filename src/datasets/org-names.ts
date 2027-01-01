import type { OptionSpec, OptionSpecs } from '@db-lyon/flowkit'

/** The option that gives `nameFinder` its namespace. It can be null, because a project without a package has none. */
export type Namespace = string | null
export const namespaceOption: OptionSpec = {
  type: ['string', 'null'], description: 'A namespace to add to, or remove from, names that the org does not have.',
}

/** The namespace, and a switch for a project whose library task always sets one. */
export type NamespaceOptions = { namespace_inject?: Namespace; inject_namespaces?: boolean }
export const namespaceOptions: OptionSpecs = {
  namespace_inject: namespaceOption,
  inject_namespaces: { type: 'boolean', default: true, description: 'Whether to use namespace_inject. Without it, the org must have each name as it is written.' },
}
export const namespaceFor = ({ namespace_inject, inject_namespaces = true }: NamespaceOptions): Namespace | undefined => inject_namespaces ? namespace_inject : undefined

/**
 * Find a name among those the org has, in any case. If it is not there, try it with the namespace
 * added or removed, so the same project works in a packaged and an unpackaged org.
 */
export function nameFinder(names: readonly string[], namespace?: Namespace): (name: string) => string | undefined {
  const known = new Map(names.map(name => [name.toLowerCase(), name]))
  return name => {
    const lower = name.toLowerCase()
    const prefix = namespace && `${namespace.toLowerCase()}__`
    const other = !prefix ? undefined : lower.startsWith(prefix) ? lower.slice(prefix.length) : lower.split('__').length === 2 ? prefix + lower : undefined
    return known.get(lower) ?? (other && known.get(other))
  }
}
