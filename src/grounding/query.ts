import { z } from 'zod'
import { NimbaError } from '../errors.js'
export type PackageCycle = { packages: string[]; edges: {
  from: string; to: string; kind: 'declared' | 'inferred'; path: string; reference: string
}[] }

const term = z.string().trim().min(1).max(200)
const filters = {
  type: term.optional().describe('Metadata API type such as CustomField or ApexClass'),
  package: term.optional().describe('Package name, or directory for an unnamed package'),
  limit: z.int().min(1).max(100).optional(),
}
export const searchFields = {
  context: z.boolean().optional().describe('Include direct local references for the first three matches. Enabled by default in MCP.'),
  query: term.describe('Keywords or API name. Use semantic for a description of intent.'),
  semantic: z.boolean().optional().describe('Combine local Ollama embeddings with keyword, object and package matches. Cannot be combined with org.'),
  ...filters,
  object: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,254}$/).optional().describe('Limit to fields of one object'),
  org: term.optional().describe('Also compare visible fields in this existing org. Requires object.'),
}
export const impactFields = {
  name: term.describe('Exact component name, including the object for a field'),
  ...filters,
  depth: z.int().min(1).max(10).optional().describe('Levels of incoming references. Defaults to one.'),
}
export const historyFields = { name: impactFields.name, ...filters }
export const cycleFields = { limit: filters.limit }
export const metadataRequest = z.union([
  z.strictObject(searchFields), z.strictObject(impactFields),
  z.strictObject({ history: historyFields.name, ...filters }),
  z.strictObject({ cycles: z.literal(true), ...cycleFields }),
])
export type MetadataRequest = z.infer<typeof metadataRequest>
export type Related = { name: string; type: string; package?: string; path: string; ambiguous: boolean }
export type Neighbors = { total: number; examples: Related[] }
export type MetadataItem = {
  references?: { uses: Neighbors; usedBy: Neighbors }
  type: string; name: string; package?: string; paths: string[]
  label?: string; description?: string; help?: string; dataType?: string
  orgField?: { name: string; label: string; dataType: string } | null
  via?: string
  ambiguous?: boolean
  similarity?: number
  rankScore?: number
}
export type Entry = { item: MetadataItem; references: Set<string>; referencePaths?: Map<string, string> }
export type Matches = {
  scope: 'source' | 'source-and-org-fields' | 'static-references'
  org?: string
  target?: MetadataItem
  items: MetadataItem[]
  truncated: boolean
}
export type History = { scope: 'git-history'; target: MetadataItem; commits: { id: string; date: string; subject: string }[]; truncated: boolean }
export type Cycles = { scope: 'package-cycles'; cycles: PackageCycle[]; truncated: boolean }
export type MetadataResult<T extends MetadataRequest = MetadataRequest> =
  T extends { history: string } ? History : T extends { cycles: true } ? Cycles : Matches
export function checkScope(request: MetadataRequest) {
  if ('query' in request && request.semantic && request.org) {
    throw new NimbaError('METADATA_SCOPE', 'Semantic search accepts local metadata only. Omit org or use keyword search.')
  }
  if ('query' in request && request.org && !request.object) {
    throw new NimbaError('METADATA_OBJECT', 'Specify an object to compare fields with an org.')
  }
}
