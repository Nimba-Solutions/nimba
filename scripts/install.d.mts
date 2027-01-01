export type Execute = (program: string, args: string[], cwd: string) => string
export type Release = {
  installed: string | null
  node: string
  version: string
  sha256: string | null
  newer: boolean | null
  release: string
}
export function checkRelease(current: string | null, version?: string, execute?: Execute): Release
export function install(args: string[], execute?: Execute): Release | {
  action: string
  previous: string | null
  version: string | null
  sha256?: string
  preview: boolean
  node: string
}
