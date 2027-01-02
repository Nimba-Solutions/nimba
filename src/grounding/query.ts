import type { Evidence } from './evidence.js'
import { z } from 'zod'
import type { DependencyReport, ScanCoverage } from './report.js'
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
export const analysisFields = {
  ...filters,
  depth: z.int().min(1).max(10).optional().describe('Maximum path length. Omit to follow the entire graph.'),
}
export const testFields = { tests: z.array(term).min(1).max(100).describe('Changed component API names.'), ...analysisFields }
export const changeFields = {
  base: term.describe('Local Git commit, tag or branch to compare with the current worktree.'),
  depth: analysisFields.depth, limit: filters.limit,
}
export const dependencyFields = {
  org: term.optional().describe('Compare direct local references with the Salesforce dependency API (beta) in an existing org.'),
  components: z.array(term).min(1).max(100).describe('API names, qualified fields, project-relative files or folders ending in /.'),
  type: filters.type,
  package: filters.package,
  direction: z.enum(['uses', 'used-by', 'both']).optional().describe('Trace prerequisites, incoming references or both.'),
  depth: z.int().min(1).max(10).optional().describe('Levels per direction. Defaults to one.'),
  plan: z.boolean().optional().describe('Preview extraction with transitive prerequisites, reverse impact and a draft package.xml. Omit depth and direction.'),
}
export const flowCheckFields = {
  since: term.optional().describe('Compare findings with a local Git revision.'),
  offset: z.int().min(0).max(25000).optional().describe('Number of findings to skip.'),
  limit: filters.limit,
}
export const metadataRequest = z.union([
  z.strictObject({ checkFlows: z.literal(true), ...flowCheckFields }),
  z.strictObject(changeFields),
  z.strictObject(testFields), z.strictObject({ hotspots: z.literal(true), ...analysisFields }),
  z.strictObject(dependencyFields),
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
  activation?: { operation: string; object: string; path: string; line: number }
  ambiguous?: boolean
  similarity?: number
  rankScore?: number
}
export type Entry = { item: MetadataItem; evidence: (Evidence & { path: string })[]; inactive?: boolean; testClass?: boolean }
export type Step = {
  from: string; to: string; path: string; line: number; kind: string; possible: boolean
  operation?: string; object?: string
}
export type TestSelection = {
  scope: 'impacted-tests'
  changes?: { base: string; components: string[]; selectedNames: string[]; removed: string[]; unsupported: string[]; warnings: string[] }
  targets: MetadataItem[]
  items: (MetadataItem & { possible: boolean; chain: Step[] })[]
  total: number
  truncated: boolean
}
export type Hotspots = {
  scope: 'coupling-hotspots'
  items: (MetadataItem & {
    incoming: number; outgoing: number; dependents: number; dependencies: number
    possibleDependents: number; possibleDependencies: number; score: number
  })[]
  total: number
  truncated: boolean
}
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
  T extends { checkFlows: true } ? {
    scope: 'flow-checks'; scanned: number; total: number; introduced: number; truncated: boolean; offset: number
    items: Awaited<ReturnType<typeof import('./flow-audit.js').flowAudit>>['findings']
  } :
  T extends { tests: string[] } | { base: string } ? TestSelection & { coverage: ScanCoverage } :
  T extends { hotspots: true } ? Hotspots & { coverage: ScanCoverage } :
  T extends { components: string[] } ? DependencyReport :
  T extends { history: string } ? History : T extends { cycles: true } ? Cycles : Matches
export function checkScope(request: MetadataRequest) {
  if ('components' in request && request.plan && (request.direction || request.depth)) {
    throw new NimbaError('METADATA_SCOPE', 'Extraction follows the full dependency chain. Omit depth and direction.')
  }
  if ('query' in request && request.semantic && request.org) {
    throw new NimbaError('METADATA_SCOPE', 'Semantic search accepts local metadata only. Omit org or use keyword search.')
  }
  if ('query' in request && request.org && !request.object) {
    throw new NimbaError('METADATA_OBJECT', 'Specify an object to compare fields with an org.')
  }
}
