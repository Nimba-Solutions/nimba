import type { Evidence } from './parse.js'

export type Vertex = { id: string; name: string; type: string; package: string; paths: string[] }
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
}
