import { z } from 'zod'
import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { elementRemover } from './element-remover.js'
import type { FileChange } from './source.js'

const where = { find: z.string().min(1), paths: z.array(z.string()).optional() }
const PatternSchema = z.union([
  z.strictObject({ ...where, replace: z.string() }),
  z.strictObject({ ...where, replace_env: z.string() }),
  z.strictObject({ ...where, replace_record_id_query: z.string(), api: z.enum(['rest', 'tooling']).default('rest') }),
  z.strictObject({ ...where, inject_username: z.literal(true) }),
  z.strictObject({ ...where, inject_org_url: z.literal(true) }),
])
type Pattern = z.infer<typeof PatternSchema>

const TransformsSchema = z.array(z.union([
  z.literal('clean_meta_xml').transform(() => ({ transform: 'clean_meta_xml' as const })),
  z.strictObject({ transform: z.literal('clean_meta_xml') }),
  z.strictObject({ transform: z.literal('find_replace'), options: z.strictObject({ patterns: z.array(PatternSchema).min(1) }) }),
  z.strictObject({ transform: z.literal('remove_elements'), options: z.strictObject({ xpath: z.string(), paths: z.array(z.string()) }) }),
]))
type Transform = z.infer<typeof TransformsSchema>[number]

/** The file changes that the `transforms` option of a deployment asks for. */
export async function transforms(spec: unknown, org: Org): Promise<FileChange[]> {
  const parsed = TransformsSchema.safeParse(spec)
  if (!parsed.success) {
    throw new NimbaError('INVALID_TRANSFORM', `Nimba supports the transforms clean_meta_xml, find_replace and remove_elements. ${z.prettifyError(parsed.error)}`)
  }
  return (await Promise.all(parsed.data.map(item => changesOf(item, org)))).flat()
}

async function changesOf(item: Transform, org: Org): Promise<FileChange[]> {
  if (item.transform === 'clean_meta_xml') return [cleanMetaXml]
  if (item.transform === 'find_replace') {
    return Promise.all(item.options.patterns.map(async pattern => findReplace(pattern, await replacement(pattern, org))))
  }
  const [within, remove] = [inFolders(item.options.paths), elementRemover(item.options.xpath)]
  return [(name, content) => ({ name, content: within(name) ? remove(content) : content })]
}

function inFolders(paths: string[]): (name: string) => boolean {
  const folders = paths.map(path => path.replace(/\/*$/, '/'))
  return name => folders.some(folder => name.startsWith(folder))
}

/** Remove the package versions that a retrieve writes, because they rarely match the target org. */
export const cleanMetaXml: FileChange = (name, content) => ({
  name,
  content: /^(classes|triggers|pages|aura|components)\/.*-meta\.xml$/.test(name)
    ? content.replace(/\s*<packageVersions>[\s\S]*?<\/packageVersions>/g, '') : content,
})

async function replacement(pattern: Pattern, org: Org): Promise<string> {
  if ('replace' in pattern) return pattern.replace
  if ('inject_username' in pattern) return org.identity.username
  if ('inject_org_url' in pattern) return org.connection.instanceUrl
  if ('replace_env' in pattern) {
    const value = process.env[pattern.replace_env]
    if (value === undefined) throw new NimbaError('MISSING_VARIABLE', `The environment variable ${pattern.replace_env} is not set.`)
    return value
  }
  const rows = await org.query<{ Id?: string }>(pattern.replace_record_id_query, { tooling: pattern.api === 'tooling' })
  const id = rows[0]?.Id
  if (rows.length !== 1 || !id) {
    throw new NimbaError('RECORD_NOT_UNIQUE', `This query must return the Id of one record, and it returned ${rows.length} record(s): ${pattern.replace_record_id_query}`)
  }
  return id
}

const escapeXml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** In XML, only the text between tags changes. */
function findReplace({ find, paths }: Pattern, value: string): FileChange {
  const within = paths && inFolders(paths)
  return (name, content) => {
    if (within && !within(name)) return { name, content }
    if (!content.trimStart().startsWith('<?xml')) return { name, content: content.replaceAll(find, () => value) }
    const [from, to] = [escapeXml(find), escapeXml(value)]
    return { name, content: content.replace(/>[^<]+</g, text => '>' + text.slice(1, -1).replaceAll(from, () => to) + '<') }
  }
}
