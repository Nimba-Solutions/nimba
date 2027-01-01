import { glob, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { elementRemover } from '../metadata/element-remover.js'
import { ProjectFiles } from './project-files.js'

const Elements = z.array(z.strictObject({ path: z.string(), xpath: z.string() })).min(1)
type Options = { xpath?: string; path?: string; elements?: unknown; chdir?: string }

export class RemoveElementsXPath extends ProjectFiles<Options> {
  static override description = 'Remove the elements that an XPath selects from XML files of the project.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', description: 'The files to change, with *, ? and ** as wildcards. Needs xpath.' },
    xpath: { type: 'string', description: 'The elements to remove, such as //ns:relatedLists. ns: stands for the Salesforce metadata namespace.' },
    elements: { type: 'array', description: 'Several removals, each with path and xpath.' },
    chdir: { type: 'string', description: 'The folder that the paths start from. Defaults to the project folder.' },
    output_style: { type: 'string', enum: ['salesforce'], description: 'Accepted for older CumulusCI projects. Files are always written as Salesforce writes them.' },
  }
  static override outputs = { changed: { type: 'array' as const, description: 'The files that changed.' } }

  async execute(): Promise<TaskResult> {
    const { path, xpath: expression, elements, chdir = '.' } = this.options
    if ((path === undefined) !== (expression === undefined) || (path === undefined) === (elements === undefined)) {
      throw new NimbaError('INVALID_OPTIONS', 'Set path and xpath, or set elements.')
    }
    const parsed = Elements.safeParse(elements ?? [{ path, xpath: expression }])
    if (!parsed.success) throw new NimbaError('INVALID_OPTIONS', z.prettifyError(parsed.error))
    const cwd = resolve(this.ctx.projectDir, chdir)
    const changed = new Set<string>()
    for (const { path, remove } of parsed.data.map(row => ({ path: row.path, remove: elementRemover(row.xpath) }))) {
      for await (const name of glob(path, { cwd })) {
        const text = await readFile(join(cwd, name), 'utf8')
        const result = remove(text)
        if (result === text) continue
        await writeFile(join(cwd, name), result)
        changed.add(name)
      }
    }
    this.logger.info(changed.size ? `Changed ${[...changed].join(', ')}.` : 'No file has such an element.')
    return { success: true, data: { changed: [...changed] } }
  }
}
