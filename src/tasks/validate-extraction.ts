import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { packagePath } from '../grounding/files.js'
import { supported } from '../grounding/parse.js'
import { extractionSource } from '../grounding/stage.js'
import { deployPackage, inTemporaryFolder } from '../metadata/metadata-api.js'
import { convert, exists, withPackage } from '../metadata/source.js'
import { readXml } from '../metadata/xml.js'
import { listOption, toList, type List } from '../options.js'
import { OrgTask } from './task.js'

const member = z.string().min(1).refine(value => !value.includes('*'))
const group = z.strictObject({ name: z.string().regex(/^\w+$/), members: z.union([member, z.array(member).min(1)]) })
const shape = z.strictObject({
  '@xmlns': z.literal('http://soap.sforce.com/2006/04/metadata'),
  types: z.union([group, z.array(group).min(1)]),
  version: z.string().regex(/^\d{2,3}(?:\.0)?$/),
})
const mismatch = () => new NimbaError('METADATA_MANIFEST', 'The converted package must contain exactly the named members of the extraction plan.')

function manifest(xml: string) {
  const parsed = shape.safeParse(readXml(xml, 'Package'))
  if (!parsed.success) throw mismatch()
  const { version, types } = parsed.data
  const groups = [types].flat()
  if (new Set(groups.map(group => group.name)).size !== groups.length) throw mismatch()
  const keys = groups.flatMap(({ name, members }) => [members].flat().map(value => name + ':' + value))
  if (new Set(keys.map(key => key.toLowerCase())).size !== keys.length) throw mismatch()
  return { version, keys: keys.sort() }
}

function checkFile(path: string, files: Map<string, string>) {
  if (!path || packagePath(path) !== path || !supported(path)) {
    throw new NimbaError('METADATA_SOURCE', 'Select source files inside a Salesforce package directory.')
  }
  // The metadata index covers only part of a Lightning bundle, such as the template and controller.
  if (/(^|\/)lwc\//.test(path)) {
    throw new NimbaError('METADATA_PARTIAL', 'Extraction validation cannot include Lightning web components until it can check every file in the bundle.')
  }
  if (/\.(cls|trigger|page|component)(-meta\.xml)?$/.test(path)) {
    const source = path.replace(/-meta\.xml$/, '')
    if (!files.has(source) || !files.has(source + '-meta.xml')) {
      throw new NimbaError('METADATA_PARTIAL', 'Include both ' + source + ' and its -meta.xml file.')
    }
  }
}

async function prepare(root: string, files: Map<string, string>, version: string) {
  const source = join(root, 'source')
  const output = join(root, 'converted')
  for (const [path, body] of files) {
    checkFile(path, files)
    const target = join(source, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, body, { flag: 'wx' })
  }
  // Deploy replacements can read environment values or other files outside the screened snapshot.
  if (!files.size || !await convert(source, 'metadata', output, { version, replacements: false })
    || !await exists(join(output, 'package.xml'))) throw mismatch()
  return output
}

export class ValidateExtraction extends OrgTask<{ components: List }> {
  static override description = 'Validate an extraction in a scratch org and run local Apex tests without saving changes.'
  static override optionsSchema: OptionSpecs = {
    components: listOption('API names, object-qualified fields or project-relative folders ending in /.', true),
  }
  static override outputs = {
    validation_id: { type: 'string' as const, description: 'Salesforce validation ID.' },
    components: { type: 'integer' as const, description: 'Number of components Salesforce validated.' },
  }

  async execute(): Promise<TaskResult> {
    if (this.org.identity.kind !== 'scratch') {
      throw new NimbaError('SCRATCH_REQUIRED', 'Select a scratch org to validate an extraction.')
    }
    const { files, manifest: xml, blockers } = await extractionSource(this.ctx.projectDir, toList(this.options.components))
    for (const blocker of blockers) this.logger.warn(blocker)
    const plan = manifest(xml)
    return inTemporaryFolder(async root => {
      const output = await prepare(root, files, plan.version)
      return withPackage(output, root, async directory => {
        const actual = manifest(await readFile(join(directory, 'package.xml'), 'utf8'))
        if (actual.version !== plan.version || actual.keys.length !== plan.keys.length ||
          actual.keys.some((key, i) => key !== plan.keys[i])) throw mismatch()
        const { id, numberComponentsDeployed: components } = await deployPackage(this.org, directory, this.logger, {
          checkOnly: true, testLevel: 'RunLocalTests', ignoreWarnings: false,
        })
        if (!id || !Number.isSafeInteger(components) || components < 1) {
          throw new NimbaError('METADATA_VALIDATION', 'Salesforce did not confirm the validation ID and component count. Check Deployment Status in Setup.')
        }
        return { success: true, data: { validation_id: id, components } }
      })
    })
  }
}
