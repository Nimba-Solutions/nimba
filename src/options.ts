import type { OptionSpec } from '@db-lyon/flowkit'
import { NimbaError } from './errors.js'

/** An option that holds names and values, written as YAML or as text such as `Name:Acme,Type:Partner`. */
export type Pairs = string | Record<string, unknown>
export const pairsOption = (description: string, required = false): OptionSpec => ({ type: ['string', 'object'], description, required })

export function toPairs(pairs: Pairs | undefined): Record<string, unknown> {
  if (typeof pairs !== 'string') return pairs ?? {}
  return Object.fromEntries(pairs.split(',').map(pair => {
    const colon = pair.indexOf(':')
    if (colon < 1) throw new NimbaError('INVALID_OPTIONS', `Write each value as name:value, not "${pair}". Use YAML for a value with a comma.`)
    return [pair.slice(0, colon).trim(), pair.slice(colon + 1).trim()]
  }))
}

/** A list option, written in YAML as a list or as comma-separated text. */
export type List = string | string[]
export const listOption = (description: string, required = false): OptionSpec => ({ type: ['string', 'array'], description, required })
export const toList = (value: List | undefined): string[] =>
  (Array.isArray(value) ? value : value?.split(',') ?? []).map(item => item.trim()).filter(Boolean)

/** For a library that insists on a time limit, in milliseconds. It is the longest that a timer in Node can run, 24 days. */
export const noTimeLimit = 2 ** 31 - 1
