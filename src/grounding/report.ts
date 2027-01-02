import type { Evidence } from './parse.js'

export type Vertex = { id: string; name: string; type: string; package: string; paths: string[] }
export type OrgComponent = { type: string; name: string; namespace?: string }
export type OrgReference = { from: OrgComponent; to: OrgComponent }
export type OrgEvidence = {
  references: OrgReference[]
  checked: string[]
  warnings: string[]
}
export type OrgComparison = {
  checked: string[]
  matched: OrgReference[]
  sourceOnly: OrgReference[]
  orgOnly: OrgReference[]
  warnings: string[]
}
export type ScanCoverage = {
  files: number
  components: number
  unsupported: Record<string, number>
  skipped: number
  fallback: string[]
}
export type Link = Evidence & {
  from: string
  to?: string
  path: string
  resolution: 'resolved' | 'ambiguous' | 'dynamic' | 'unresolved'
  candidates?: string[]
}
export type Graph = { nodes: Vertex[]; edges: Link[] }
export type Extraction = {
  move: string[]
  shared: string[]
  external: string[]
  consumers: string[]
  access: string[]
  ui: string[]
  blockers: string[]
  manifest: string
}
export type DependencyReport = Graph & {
  scope: 'dependencies'
  seeds: string[]
  truncated: boolean
  plan?: Extraction
  comparison?: OrgComparison
  coverage?: ScanCoverage
}
