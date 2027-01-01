import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { readShape, type ScratchShape } from '../salesforce/scratch-definition.js'

/** A name for an org in this project. It is also part of a file name. */
export const OrgName = z.string().regex(/^\w[\w-]*$/, 'An org name holds letters, digits, _ and -.')

const Days = z.int().min(1).max(30)
export const scratchReleases = ['preview', 'previous'] as const
const Release = z.enum(scratchReleases)

const ScratchSchema = z.strictObject({
  /** The Salesforce scratch org definition. Defaults to `orgs/<name>.json`. */
  config_file: z.string().optional(),
  /** Defaults to 7 for `dev`, and 1 for the rest. */
  days: Days.optional(),
  /** Create the org with the namespace in sfdx-project.json. */
  namespaced: z.boolean().optional(),
  /** The flow that Nimba runs in the org once, right after it creates it. */
  setup_flow: z.string().optional(),
  /** Leave out the ancestors of the package versions in sfdx-project.json. */
  noancestors: z.boolean().optional(),
  /** The Salesforce release of the org, while the Dev Hub is on another one. */
  release: Release.optional(),
})
export const OrgsSchema = z.strictObject({ scratch: z.record(OrgName, ScratchSchema).default({}) }).prefault({})

/** A scratch org that `nimba org scratch` named: the definition it uses, and what it changes in that. */
export const NamedScratchSchema = z.strictObject({ config: z.string(), days: Days.optional(), release: Release.optional(), hub: z.string().optional() })
export type NamedScratch = z.infer<typeof NamedScratchSchema>

export type ScratchDefinition = {
  file: string
  days: number
  namespaced: boolean
  noancestors: boolean
  release?: (typeof scratchReleases)[number]
  setupFlow?: string
  /** The Dev Hub to create the org from. Without one, Nimba's default. */
  hub?: string
}
export type ScratchDefinitions = ReadonlyMap<string, ScratchDefinition>

/** The names every project has, when it holds their definition files. */
const builtIn = ['dev', 'feature', 'beta', 'release']
const defaultDays = (name: string) => name === 'dev' ? 7 : 1
const defaultFile = (name: string) => `orgs/${name}.json`

/** The scratch orgs a project can create, by name. */
export function scratchDefinitions(projectDir: string, { scratch }: z.infer<typeof OrgsSchema>): ScratchDefinitions {
  const present = builtIn.filter(name => existsSync(join(projectDir, defaultFile(name))))
  return new Map([...new Set([...present, ...Object.keys(scratch)])].map(name => {
    const { config_file = defaultFile(name), days = defaultDays(name), namespaced = false, noancestors = false, setup_flow: setupFlow, release } = scratch[name] ?? {}
    return [name, { file: join(projectDir, config_file), days, namespaced, noancestors, setupFlow, release }]
  }))
}

/** What Salesforce is asked for: the definition file, the project's namespace if the org has one, and the release if it differs from the Dev Hub's. */
export function requestedShape(projectDir: string, { file, namespaced, release }: ScratchDefinition): ScratchShape {
  const shape = { ...readShape(file), ...release && { release } }
  if (!namespaced) return shape
  const { namespace } = readShape(join(projectDir, 'sfdx-project.json'))
  if (!namespace) throw new NimbaError('SCRATCH_DEFINITION', 'A namespaced org needs a namespace in sfdx-project.json.')
  return { ...shape, namespace }
}
