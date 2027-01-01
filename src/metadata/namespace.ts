import { NimbaError } from '../errors.js'
import { installedPackages } from '../packages/versions.js'
import type { Org } from '../salesforce/org.js'
import type { FileChange } from './source.js'

/** Whether a package with this namespace is installed in the org. */
export const hasPackage = async (org: Org, namespace: string): Promise<boolean> =>
  (await installedPackages(org)).some(found => found.namespace === namespace)

export type NamespaceUse = {
  namespace: string
  /** The package is installed as managed, so its components carry the prefix. */
  managed: boolean
  /** The org itself has the namespace. */
  namespacedOrg: boolean
}

export type NamespaceOptions = { namespace_inject?: string | null; managed?: boolean; namespaced_org?: boolean }

/** How to fill in the tokens for this org. Without a namespace they become nothing. What the options leave open depends on what the org has. */
export async function usesOf(org: Org, { namespace_inject: namespace, managed, namespaced_org: namespacedOrg }: NamespaceOptions): Promise<NamespaceUse> {
  if (!namespace) {
    if (managed || namespacedOrg) throw new NimbaError('INVALID_OPTIONS', 'Set namespace_inject to fill in namespace tokens.')
    return { namespace: '', managed: false, namespacedOrg: false }
  }
  return { namespace, managed: managed ?? await hasPackage(org, namespace), namespacedOrg: namespacedOrg ?? org.namespace === namespace }
}

/** Replace the namespace tokens in file names and content with the prefix, or with nothing. */
export function injectNamespace({ namespace, managed, namespacedOrg }: NamespaceUse): FileChange {
  const prefix = managed ? `${namespace}__` : ''
  const orgPrefix = namespacedOrg ? `${namespace}__` : ''
  const rename = (text: string) => text.replaceAll('___NAMESPACE___', prefix)
  return (name, content) => {
    const text = content
      .replaceAll('%%%NAMESPACE%%%', prefix)
      .replaceAll('%%%NAMESPACE_DOT%%%', managed ? `${namespace}.` : '')
      .replaceAll('%%%NAMESPACE_OR_C%%%', managed ? namespace : 'c')
      .replaceAll('%%%NAMESPACED_ORG%%%', orgPrefix)
      .replaceAll('%%%NAMESPACED_ORG_OR_C%%%', namespacedOrg ? namespace : 'c')
    return {
      name: rename(name).replaceAll('___NAMESPACED_ORG___', orgPrefix),
      content: name === 'package.xml' ? rename(text) : text,
    }
  }
}

/** Put namespace tokens where a namespace is written out in file names and content. */
export const tokenizeNamespace = (namespace: string): FileChange => (name, content) => ({
  name: name.replaceAll(`${namespace}__`, '___NAMESPACE___'),
  content: content.replaceAll(`${namespace}__`, '%%%NAMESPACE%%%').replaceAll(`${namespace}:`, '%%%NAMESPACE_OR_C%%%:'),
})

/** Remove a namespace that is written out in file names and content. */
export const stripNamespace = (namespace: string): FileChange => (name, content) => ({
  name: name.replaceAll(`${namespace}__`, ''),
  content: content.replaceAll(`${namespace}__`, '').replaceAll(`${namespace}:`, 'c:'),
})
