import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'

/** The dependencies that another file, an sfdx-project.json, lists. */
export type SfdxProject = { project: string; package_directory?: string; password_env_names?: Record<string, string> }
/** `packageId` starts with 0Ho. It is unknown when the file names a version directly. */
export type SfdxPackage = { versionId: string; packageId?: string; label: string; password_env_name?: string }

const packageId = /^0Ho\w{12}(\w{3})?$/
const versionId = /^04t\w{12}(\w{3})?$/
const versionNumber = /^(\d+)\.(\d+)\.(\d+)\.(\d+|LATEST|RELEASED)$/

const DeclarationSchema = z.object({
  package: z.string().optional(), packageId: z.string().optional(), subscriberPackageVersionId: z.string().nullish(),
  versionNumber: z.string().optional(), branch: z.string().nullish(),
})
type Declaration = z.infer<typeof DeclarationSchema>
const ProjectSchema = z.object({
  packageDirectories: z.array(z.object({ path: z.string(), branch: z.string().nullish(), dependencies: z.array(DeclarationSchema).default([]) })),
  packageAliases: z.record(z.string(), z.string()).default({}),
})

/** The package versions that an sfdx-project.json lists, in the order of the file. `folder` is the repository, and `origin` names it. */
export async function readSfdxProject({ project: file, package_directory: only, password_env_names: keys = {} }: SfdxProject, { folder, origin, devHub }: {
  folder: string; origin: string; devHub: () => Promise<Org>
}): Promise<SfdxPackage[]> {
  const name = [file, origin].filter(Boolean).join(' of ')
  const fail = (message: string, cause?: unknown) => new NimbaError('INVALID_DEPENDENCY', message, { cause })
  let contents: unknown
  try {
    contents = JSON.parse((await readFile(join(folder, file), 'utf8')).replace(/^\uFEFF/, ''))
  } catch (error) {
    throw fail(`Nimba cannot read ${name}: ${(error as Error).message}`, error)
  }
  const { data, error } = ProjectSchema.safeParse(contents)
  if (!data) throw fail(`${name} is not a valid Salesforce DX project.\n${z.prettifyError(error)}`)
  const directories = data.packageDirectories.filter(({ path }) => only === undefined || path === only)
  if (only !== undefined && directories.length !== 1) throw fail(`${name} needs exactly one package directory with the path ${only}.`)

  const found: SfdxPackage[] = []
  for (const { path, branch, dependencies } of directories) {
    for (const declaration of dependencies) {
      const { id, ...rest } = await resolve(declaration, branch).catch((error: Error) => {
        throw new NimbaError(error instanceof NimbaError ? error.code : 'DEPENDENCY_FAILED',
          `${name} lists ${JSON.stringify(declaration)} for ${path}. ${error.message}`, { cause: error })
      })
      const key = [rest.identifier, id, rest.packageId].find(key => key !== undefined && Object.hasOwn(keys, key))
      found.push({ versionId: id, packageId: rest.packageId, label: rest.label, ...key !== undefined && { password_env_name: keys[key] } })
    }
  }
  return found

  async function resolve(declaration: Declaration, inherited: string | null | undefined): Promise<{ id: string; label: string; identifier?: string; packageId?: string }> {
    const { package: alias, packageId: byId, subscriberPackageVersionId: explicit, versionNumber: number = '' } = declaration
    if (explicit != null) {
      if (!versionId.test(explicit)) throw fail(`${explicit} is not the ID of a package version.`)
      return { id: explicit, label: explicit }
    }
    const identifier = alias ?? byId
    if (identifier === undefined || (alias !== undefined && byId !== undefined)) throw fail('It has to name one package.')
    const id = Object.hasOwn(data!.packageAliases, identifier) ? data!.packageAliases[identifier]! : identifier
    if (versionId.test(id)) return { id, label: identifier, identifier }
    if (!packageId.test(id)) throw fail(`${identifier} is not an ID that starts with 0Ho or 04t, or an alias of one.`)
    const [, major, minor, patch, build] = versionNumber.exec(number) ?? []
    if (!build) throw fail('Its versionNumber has to be like 1.2.0.LATEST, 1.2.0.RELEASED or 1.2.0.4.')
    const branch = declaration.branch ?? inherited
    const version = `Package2Id = ${quote(id)} AND MajorVersion = ${major} AND MinorVersion = ${minor} AND PatchVersion = ${patch}`
    const onBranch = (name?: string | null) => `Branch = ${name ? quote(name) : 'null'}`
    // Salesforce looks at versions without a branch too, but only for LATEST and a branch that the directory gave.
    const scopes = build === 'RELEASED' ? ['IsReleased = true']
      : [onBranch(branch), ...build === 'LATEST' && branch && declaration.branch == null ? [onBranch()] : []]
    const hub = await devHub()
    for (const scope of scopes) {
      const newest = /^\d+$/.test(build) ? Number(build)
        : (await hub.query<{ expr0: number | null }>(`SELECT MAX(BuildNumber) FROM Package2Version WHERE ${version} AND ${scope} AND IsDeprecated != true`, { tooling: true }))[0]?.expr0
      if (newest == null) continue
      const [row] = await hub.query<{ SubscriberPackageVersionId: string }>(
        `SELECT SubscriberPackageVersionId FROM Package2Version WHERE ${version} AND BuildNumber = ${newest} AND ${scope}`, { tooling: true })
      if (row) return { id: row.SubscriberPackageVersionId, label: `${identifier} ${major}.${minor}.${patch}.${newest}`, identifier, packageId: id }
    }
    throw new NimbaError('PACKAGE_NOT_FOUND', `The Dev Hub ${hub.identity.username} has no such version where ${scopes.join(' or ')}.`)
  }
}
