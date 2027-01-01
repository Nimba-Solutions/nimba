import { existsSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { InvalidArgumentError, Option, type Command } from 'commander'
import yaml from 'js-yaml'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { currentBranch } from '../github/checkout.js'
import { standardProject } from '../import/index.js'
import { Project } from '../daemon/sdk.js'
import { redact } from '../services/redact.js'
import { apiVersion, configFromSfdx, namespace, prefixes, projectName, sourceFormats, usualTests, writeProject, type NewProject } from './new-project.js'
import { paint } from './run-style.js'
import { ask, heading, logger, print, success, table, warn } from './terminal.js'

type Answers = Partial<Record<keyof NewProject, string>>

export function projectCommands(program: Command) {
  const project = program.command('project').description('Create or inspect a project.')

  project.command('init').description('Create a project here. Noninteractive runs use defaults.')
    .option('--name <name>', 'project name (defaults to folder name)', checked(projectName))
    .option('--package-name <name>', 'package name (defaults to project name)')
    .option('--namespace <namespace>', 'managed package namespace', checked(namespace))
    .option('--api-version <version>', 'the Salesforce API version', checked(apiVersion))
    .addOption(new Option('--source-format <format>', 'how the project stores its source').choices(sourceFormats))
    .option('--extend <repository>', 'base project (EDA, NPSP or a GitHub URL)', repositoryOf)
    .option('--default-branch <branch>', 'defaults to the current branch or main')
    .option('--feature-prefix <prefix>', 'feature branch prefix')
    .option('--beta-prefix <prefix>', 'beta tag prefix')
    .option('--release-prefix <prefix>', 'release tag prefix')
    .option('--test-name-match <pattern>', 'Apex test class pattern (% matches any text)')
    .option('--code-coverage <percent>', 'minimum Apex coverage (0 disables the check)', checked(percent))
    .option('--no-prompt', 'use defaults without prompting')
    .action(async ({ prompt, ...given }: Answers & { prompt: boolean }) => {
      const directory = process.cwd()
      if (existsSync(join(directory, 'nimba.yml'))) throw new NimbaError('NIMBA_EXISTS', 'This folder already has a nimba.yml.')
      const settings = await complete(given, directory, prompt && process.stdin.isTTY)
      const { written, kept } = writeProject(directory, settings)
      success(`Created ${settings.name} · ${settings.sourceFormat} · API ${settings.apiVersion}`)
      const rows: [string, string][] = [['Wrote', written.join('\n')]]
      if (kept.length) rows.push(['Kept', kept.join('\n')])
      table(rows)
    })

  project.command('import').description('Create nimba.yml from sfdx-project.json.')
    .option('--name <name>', 'project name (defaults to folder name)', checked(projectName))
    .option('--print', 'print the file instead')
    .action(({ name, print: only }: { name?: string; print?: boolean }) => {
      const directory = process.cwd()
      const content = configFromSfdx(directory, name ?? folderName(directory))
      if (only) return print(content.trimEnd())
      if (existsSync(join(directory, 'nimba.yml'))) throw new NimbaError('NIMBA_EXISTS', 'This folder already has a nimba.yml. Use --print to see what the import would write.')
      writeFileSync(join(directory, 'nimba.yml'), content, { flag: 'wx' })
      success('Wrote nimba.yml')
    })

  project.command('info').description('Show project settings and defaults.').action(async () => {
    const settings = yaml.dump((await Project.load()).config.project, { lineWidth: -1 }).trimEnd()
    if (!process.stdout.isTTY) return print(settings)
    heading('Project')
    print(redact(settings).replace(/^ *[\w-]+:(?= |$)/gm, key => paint('active', key, process.stdout)))
  })

  project.command('dependencies').description('Resolve dependencies in installation order.')
    .option('--resolution-strategy <name>', 'which versions to use', 'production')
    .action(async ({ resolutionStrategy }: { resolutionStrategy: string }) => {
      const labels = await (await Project.load()).dependencies(resolutionStrategy, logger)
      if (!process.stdout.isTTY) {
        for (const label of labels) print(redact(label))
        return
      }
      heading(labels.length ? `Dependencies · ${resolutionStrategy}` : 'No dependencies')
      table(labels.map((label, index) => [String(index + 1), label]))
    })
}

const percent = z.string().regex(/^(?:\d{1,2}|100)$/, 'Write a whole number from 0 to 100.')
const wellKnown: Record<string, string> = { EDA: 'https://github.com/SalesforceFoundation/EDA', NPSP: 'https://github.com/SalesforceFoundation/NPSP' }

/** Give each setting that has no option an answer: the user's, or the default. */
export async function complete(given: Answers, directory: string, prompt: boolean): Promise<NewProject> {
  const answer = async (setting: keyof NewProject, question: string, usual: string, check: (text: string) => string = text => text) => {
    const known = given[setting]
    if (known !== undefined || !prompt) return known ?? usual
    for (;;) {
      try {
        return check(await ask(`${question}${usual && ` [${usual}]`}: `) || usual)
      } catch (error) {
        warn(error instanceof Error ? error.message : String(error))
      }
    }
  }
  const name = await answer('name', 'Project name', folderName(directory), checked(projectName))
  const optional = <T extends string>(check: (text: string) => T) => (text: string) => text && check(text)
  return {
    name,
    packageName: await answer('packageName', 'Package name', name),
    namespace: await answer('namespace', 'Namespace, if this is a managed package', '', optional(checked(namespace))) || undefined,
    apiVersion: await answer('apiVersion', 'Salesforce API version', (standardProject.package as { api_version: string }).api_version, checked(apiVersion)),
    sourceFormat: await answer('sourceFormat', 'Source format, sfdx or mdapi', 'sfdx', checked(z.enum(sourceFormats))) as NewProject['sourceFormat'],
    extend: await answer('extend', 'Project that this one extends: EDA, NPSP or a GitHub URL', '', optional(repositoryOf)) || undefined,
    defaultBranch: await answer('defaultBranch', 'Default branch', await currentBranch(directory) ?? 'main'),
    featurePrefix: await answer('featurePrefix', 'Feature branch prefix', prefixes.feature),
    betaPrefix: await answer('betaPrefix', 'Beta tag prefix', prefixes.beta),
    releasePrefix: await answer('releasePrefix', 'Release tag prefix', prefixes.release),
    testNameMatch: await answer('testNameMatch', 'Names of the Apex test classes, where % matches any text', usualTests),
    codeCoverage: Number(await answer('codeCoverage', 'Least Apex code coverage in percent, or 0 to check nothing', '75', checked(percent))),
  }
}

export const folderName = (directory: string) => basename(directory).replace(/[^\w-]+/g, '-')

function repositoryOf(text: string): string {
  const url = wellKnown[text.toUpperCase()] ?? text
  if (!/^https:\/\/[^/\s]+\/[\w-]+\/[\w.-]+$/.test(url)) throw new InvalidArgumentError('Give EDA, NPSP, or a URL such as https://github.com/acme/project.')
  return url
}

/** Reads the value of an option, or an answer. The error says what is wrong with it. */
function checked<T extends string>(schema: z.ZodType<T>): (text: string) => T {
  return text => {
    const { data, error } = schema.safeParse(text)
    if (error) throw new InvalidArgumentError(error.issues[0]!.message)
    return data
  }
}
