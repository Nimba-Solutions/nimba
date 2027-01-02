import { z } from 'zod'
import { NimbaError } from '../errors.js'

const term = z.string().trim().min(1).max(200)
const filters = {
  type: term.optional().describe('Metadata API type such as CustomField or ApexClass'),
  package: term.optional().describe('Package name, or directory for an unnamed package'),
  limit: z.int().min(1).max(100).optional(),
}
export const searchFields = {
  query: term.describe('Keywords or API name. All terms must match.'),
  ...filters,
  object: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,254}$/).optional().describe('Limit to fields of one object'),
  org: term.optional().describe('Also compare visible fields in this existing org. Requires object.'),
}
export const impactFields = {
  name: term.describe('Exact component name, including the object for a field'),
  ...filters,
  depth: z.int().min(1).max(10).optional().describe('Levels of incoming references. Defaults to one.'),
}
export const metadataRequest = z.union([z.strictObject(searchFields), z.strictObject(impactFields)])
export type MetadataRequest = z.infer<typeof metadataRequest>
export type MetadataItem = {
  type: string; name: string; package?: string; paths: string[]
  label?: string; description?: string; dataType?: string
  orgField?: { name: string; label: string; dataType: string } | null
  via?: string
  ambiguous?: boolean
}
export type Entry = { item: MetadataItem; references: Set<string> }
export type MetadataResult = {
  scope: 'source' | 'source-and-org-fields' | 'static-references'
  org?: string
  target?: MetadataItem
  items: MetadataItem[]
  truncated: boolean
}
export function checkScope(request: MetadataRequest) {
  if ('query' in request && request.org && !request.object) {
    throw new NimbaError('METADATA_OBJECT', 'Specify an object to compare fields with an org.')
  }
}
