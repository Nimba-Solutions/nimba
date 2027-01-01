import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { writeXml } from '../metadata/xml.js'

export const sourceFormats = ['sfdx', 'mdapi'] as const
export type NewProject = {
  name: string
  packageName: string
  /** Only a managed package has one. */
  namespace?: string
  apiVersion: string
  sourceFormat: (typeof sourceFormats)[number]
  /** The GitHub repository of a project that this one builds on. */
  extend?: string
  defaultBranch: string
  featurePrefix: string
  betaPrefix: string
  releasePrefix: string
  testNameMatch: string
  /** The least Apex coverage in percent. 0 checks nothing. */
  codeCoverage: number
}

export const projectName = z.string().regex(/^[\w-]+$/, 'A project name holds letters, digits, _ and -.')
export const apiVersion = z.string().regex(/^\d{2,}\.0$/, 'Write an API version such as 67.0.')
export const namespace = z.string().regex(/^[a-z](?:_?[a-z0-9])*$/i, 'A namespace starts with a letter, and holds letters, digits and single underscores.').max(15)

/** Write the files of a new project that are not there yet. Returns the names of those written, and of those kept as they were. */
export function writeProject(directory: string, project: NewProject): { written: string[]; kept: string[] } {
  if (existsSync(join(directory, 'nimba.yml'))) throw new NimbaError('NIMBA_EXISTS', 'This folder already has a nimba.yml.')
  const [written, kept]: string[][] = [[], []]
  for (const [name, content] of Object.entries(filesOf(project))) {
    const path = join(directory, name)
    if (existsSync(path)) {
      kept!.push(name)
      continue
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, { flag: 'wx' })
    written!.push(name)
  }
  return { written: written!, kept: kept! }
}

export function filesOf(project: NewProject): Record<string, string> {
  const { name, packageName, namespace, apiVersion, sourceFormat } = project
  return {
    'nimba.yml': yaml.dump(configOf(project), { lineWidth: -1 }),
    'sfdx-project.json': json({
      packageDirectories: [{ path: sourceFormat === 'sfdx' ? 'force-app' : 'src', default: true }], ...namespace && { namespace }, sourceApiVersion: apiVersion,
    }),
    'orgs/dev.json': scratchOrg(packageName, 'Dev Org', 'Developer'),
    'orgs/feature.json': scratchOrg(packageName, 'Feature Test Org', 'Developer'),
    'orgs/beta.json': scratchOrg(packageName, 'Beta Test Org', 'Developer'),
    'orgs/release.json': scratchOrg(packageName, 'Release Test Org', 'Enterprise'),
    ...starter(project),
    '.gitignore': '.sf/\n.sfdx/\nnode_modules/\nsrc.orig/\n*.log\n.DS_Store\n',
    '.github/PULL_REQUEST_TEMPLATE.md': '# Critical Changes\n\n# Changes\n\n# Issues Closed\n',
    'README.md': `# ${name}

Describe the project here.

## Develop

\`\`\`bash
nimba flow run dev_org --org dev
nimba org browser dev
\`\`\`

The first command creates a scratch org from \`orgs/dev.json\` and deploys this project to it. The second one opens the org.
`,
  }
}

function configOf({ name, packageName, namespace, apiVersion, sourceFormat, extend, ...rest }: NewProject) {
  const { defaultBranch, featurePrefix, betaPrefix, releasePrefix, testNameMatch, codeCoverage } = rest
  const git = {
    default_branch: defaultBranch, ...featurePrefix !== prefixes.feature && { prefix_feature: featurePrefix },
    ...betaPrefix !== prefixes.beta && { prefix_beta: betaPrefix }, ...releasePrefix !== prefixes.release && { prefix_release: releasePrefix },
  }
  const tests = { ...testNameMatch !== usualTests && { test_name_match: testNameMatch }, ...codeCoverage && { required_org_code_coverage_percent: codeCoverage } }
  return {
    project: {
      name, package: { name: packageName, ...namespace && { namespace }, api_version: apiVersion }, source_format: sourceFormat, git,
      ...extend && { dependencies: [{ github: extend }] },
    },
    // CumulusCI has this org in every project.
    orgs: { scratch: { qa: { config_file: 'orgs/dev.json', days: 7 } } },
    ...Object.keys(tests).length && { tasks: { run_tests: { options: tests } } },
  }
}

export const prefixes = { feature: 'feature/', beta: 'beta/', release: 'release/' }
export const usualTests = '%_TEST%'

const json = (value: object) => JSON.stringify(value, null, 2) + '\n'
const scratchOrg = (packageName: string, title: string, edition: string) => json({
  orgName: `${packageName} - ${title}`, edition,
  settings: {
    lightningExperienceSettings: { enableS1DesktopEnabled: true },
    securitySettings: { enableAdminLoginAsAnyUser: true, sessionSettings: { forceRelogin: false } },
  },
})

/** A permission set for the project's users, because Salesforce refuses to deploy an empty folder. */
function starter({ packageName, apiVersion, sourceFormat }: NewProject): Record<string, string> {
  const api = packageName.replace(/\W+/g, '_').replace(/__+/g, '_').replace(/^[^a-z]+|_$/gi, '') || 'Project'
  const permissionSet = writeXml('PermissionSet', { hasActivationRequired: 'false', label: packageName })
  if (sourceFormat === 'sfdx') return { [`force-app/main/default/permissionsets/${api}.permissionset-meta.xml`]: permissionSet }
  return {
    'src/package.xml': writeXml('Package', { types: [{ members: ['*'], name: 'PermissionSet' }], version: apiVersion }),
    [`src/permissionsets/${api}.permissionset`]: permissionSet,
  }
}

const SfdxProject = z.object({
  packageDirectories: z.array(z.object({ path: z.string(), default: z.boolean().optional(), package: z.string().optional(), dependencies: z.array(z.unknown()).default([]) })).min(1),
  namespace: z.string().nullish(),
  sourceApiVersion: z.union([z.string(), z.number()]).nullish(),
})

/** The nimba.yml of an existing Salesforce DX project. */
export function configFromSfdx(directory: string, name: string): string {
  let found: z.infer<typeof SfdxProject>
  try {
    found = SfdxProject.parse(JSON.parse(readFileSync(join(directory, 'sfdx-project.json'), 'utf8').replace(/^\uFEFF/, '')))
  } catch (error) {
    throw new NimbaError('SFDX_PROJECT_INVALID', `Cannot read the package directories in ${join(directory, 'sfdx-project.json')}.`, { cause: error })
  }
  const { packageDirectories: folders, namespace, sourceApiVersion } = found
  const main = folders.findLast(folder => folder.default) ?? (folders.length === 1 ? folders[0] : undefined)
  return yaml.dump({
    project: {
      name, package: { name: main?.package ?? name, ...namespace && { namespace }, ...sourceApiVersion && { api_version: String(sourceApiVersion) } }, source_format: 'sfdx',
      ...folders.some(({ dependencies }) => dependencies.length) && { dependencies: [{ project: 'sfdx-project.json' }] },
    },
  }, { lineWidth: -1 })
}
