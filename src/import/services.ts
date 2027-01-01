import { ServicesSchema } from '../services/project-services.js'
import type { Omission } from './convert.js'
import { isValues, type CciConfig, type Values } from './cumulusci.js'

/** The settings of an attribute, and how each value reads in nimba.yml. */
const attributeSettings = { description: String, required: Boolean, sensitive: Boolean, default: String }

/** The services that a project defines for its own tasks. */
export function convertServices(own: CciConfig, omissions: Omission[]): Record<string, Values> {
  const services: Record<string, Values> = {}
  for (const [name, service] of Object.entries(isValues(own.services) ? own.services : {})) {
    const omit = (reason: string, fix: string) => omissions.push({ kind: 'service', name, reason, fix })
    const { description, attributes, ...rest } = isValues(service) ? service : {}
    const lost = Object.keys(rest)
    const converted: Values = {
      ...description != null && { description: String(description) },
      attributes: Object.fromEntries(Object.entries(isValues(attributes) ? attributes : {}).map(([attribute, settings]) => {
        const said = Object.entries(isValues(settings) ? settings : {}).filter(([, value]) => value !== null)
        lost.push(...said.filter(([key]) => !Object.hasOwn(attributeSettings, key)).map(([key]) => `${attribute}.${key}`))
        return [attribute, Object.fromEntries(Object.entries(attributeSettings).flatMap(([key, read]) => {
          const value = said.find(([setting]) => setting === key)?.[1]
          return value === undefined ? [] : [[key, read(value)]]
        }))]
      })),
    }
    const { error } = ServicesSchema.safeParse({ [name]: converted })
    if (error) {
      omit([...new Set(error.issues.map(problem))].join(' ').replace(/\.$/, ''), 'Define it under services in nimba.yml with another name, and use that name in your tasks.')
      continue
    }
    services[name] = converted
    if (lost.length) omit(`it loses ${lost.join(', ')}, because Nimba runs no Python for a login`, 'Do that work in the task that uses the login.')
  }
  return services
}

/** An invalid name keeps its own message one level down. */
const problem = (issue: { code: string; message: string; path: PropertyKey[]; issues?: { message: string }[] }): string =>
  `${issue.path.length > 1 ? `${issue.path.slice(1).join('.')}: ` : ''}${issue.issues?.map(({ message }) => message).join(' ') || issue.message}`
