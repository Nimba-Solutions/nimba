import type { Evidence } from './parse.js'

export type Vertex = { id: string; name: string; type: string; package: string; paths: string[] }
export type OrgComponent = { type: string; name: string; namespace?: string; version?: number | 'unknown'; active?: boolean }
export function orgLabel({ namespace, type, name, version }: OrgComponent) {
  const suffix = version === 'unknown' ? 'unknown version' : version && 'v' + version
  return [namespace, type, name, suffix].filter(Boolean).join(' ')
}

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
  inactive: OrgReference[]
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
export type Prerequisite = {
  type: string; name: string; path: string; line: number
  state: 'present' | 'not-visible' | 'unknown'
  action: string
}

export type Extraction = {
  prerequisites?: Prerequisite[]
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
  bulk?: OrgEvidence
  coverage?: ScanCoverage
}
