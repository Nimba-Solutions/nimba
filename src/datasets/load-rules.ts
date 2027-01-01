import { loadRawYaml } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { readOr } from './dataset.js'

const oneOf = <const T extends string>(...values: T[]) => z.string().transform(value => value.toLowerCase()).pipe(z.enum(values))
const how = {
  api: oneOf('smart', 'rest', 'bulk').nullish(),
  batch_size: z.int().positive().nullish(),
  bulk_mode: oneOf('serial', 'parallel').nullish(),
  anchor_date: z.union([z.iso.date(), z.date().transform(date => date.toISOString().slice(0, 10))]).nullish(),
}
const RuleSchema = z.strictObject({ sf_object: z.string().min(1), priority: oneOf('low', 'medium', 'high').nullish(), load_after: z.string().nullish(), ...how })
/** Only Salesforce's own employees use channels, so Nimba passes over them. */
const FileSchema = z.array(z.union([RuleSchema, z.strictObject({ user_channels: z.array(z.unknown()) })]))

type Rule = z.infer<typeof RuleSchema>
/** How to load one object. `loadAfter` names the objects that must be there before it. */
export type LoadRule = { step: Record<string, string | number>; loadAfter: string[] }

/** Read .load.yml files. When two rules say something else about an object, the one with the higher priority counts, and then the first. */
export function readLoadRules(paths: readonly string[]): (object: string) => LoadRule {
  const rules = paths.flatMap(path => {
    const { success, data, error } = FileSchema.safeParse(readOr(path, () => loadRawYaml(path)))
    if (!success) throw new NimbaError('INVALID_LOAD_RULES', `Nimba cannot use ${path}. ${z.prettifyError(error)}`)
    return data.filter((entry): entry is Rule => 'sf_object' in entry)
  })
  const rank = ({ priority }: Rule) => ['high', 'medium', 'low'].indexOf(priority ?? 'medium')
  const ranked = rules.toSorted((a, b) => rank(a) - rank(b))
  return object => {
    const own = ranked.filter(({ sf_object }) => sf_object.toLowerCase() === object.toLowerCase())
    const step = Object.keys(how).flatMap(key => {
      const value = own.map(rule => rule[key as keyof typeof how]).find(found => found !== undefined && found !== null)
      return value === undefined || value === null ? [] : [[key, value] as const]
    })
    return { step: Object.fromEntries(step), loadAfter: own.flatMap(({ load_after }) => load_after ?? []) }
  }
}
