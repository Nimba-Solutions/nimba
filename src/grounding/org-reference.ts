import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'

const names = ['Id', 'Type', 'Name', 'Namespace']
export const dependencyColumns = ['', 'Ref'].flatMap(prefix => names.map(field => prefix + 'MetadataComponent' + field))
const label = z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u).refine(value => !sensitiveSource(value))
const endpoint = z.object({
  id: z.string().min(1).max(255).nullable(), name: label, type: label, namespace: label.nullable(),
})
export type Endpoint = z.infer<typeof endpoint>
export type Pair = { from: Endpoint; to: Endpoint }

export function invalid() {
  return new NimbaError('METADATA_ORG_REFERENCE', 'Salesforce returned an incomplete or unrelated dependency. Check access to the selected component.')
}

function read(values: Record<string, unknown>, prefix: 'MetadataComponent' | 'RefMetadataComponent'): Endpoint {
  const result = endpoint.safeParse({
    id: values[prefix + 'Id'], name: values[prefix + 'Name'], type: values[prefix + 'Type'],
    namespace: values[prefix + 'Namespace'],
  })
  if (!result.success) throw invalid()
  return result.data
}

export function readDependency(row: unknown): Pair {
  const data = z.record(z.string(), z.unknown()).safeParse(row)
  if (!data.success) throw invalid()
  return { from: read(data.data, 'MetadataComponent'), to: read(data.data, 'RefMetadataComponent') }
}
