import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path/posix'
import { expect, it } from 'vitest'

/** Lowest first. A file may import from its own layer or a lower one. */
const layers = [['errors.ts', 'policy.ts', 'json-file.ts', 'network.ts', 'options.ts'], ['salesforce/', 'services/'], ['github/', 'packages/'], ['datasets/', 'metadata/', 'grounding/'], ['conditions/', 'tasks/'], ['orgs/', 'publisher/'], ['import/'], ['plugins.ts'], ['config.ts'], ['project.ts', 'releases.ts', 'task-files.ts'], ['recovery/'], ['feedback/'], ['daemon/'], ['mcp.ts'], ['index.ts', 'cli/']]
const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/')).filter(file => file.endsWith('.ts'))
const layerOf = (file: string) => layers.findIndex(layer => layer.some(entry => entry.endsWith('/') ? file.startsWith(entry) : file === entry))
const imports = (file: string) => [...readFileSync(join('src', file), 'utf8').matchAll(/from '(\.[^']+)'/g)]
  .map(([, path]) => relative('.', join(dirname(file), path!)).replace(/\.js$/, '.ts'))

it('places every file in a layer, and imports only downward', () => {
  expect(files.filter(file => layerOf(file) < 0)).toEqual([])
  expect(files.flatMap(file => imports(file).filter(target => layerOf(target) > layerOf(file)).map(target => `${file} -> ${target}`))).toEqual([])
})

it('loads the Salesforce libraries only when it needs them, because they take a second', () => {
  const slow = /^(import|export) (?!type )[^']*from '(@salesforce\/|@modelcontextprotocol\/)/m
  expect(files.filter(file => slow.test(readFileSync(join('src', file), 'utf8')))).toEqual(['mcp.ts'])
})

it('has no import cycle', () => {
  const checked = new Set<string>()
  const visit = (file: string, path: string[]): string[] => {
    if (path.includes(file)) return [[...path, file].join(' -> ')]
    if (checked.has(file)) return []
    checked.add(file)
    return imports(file).flatMap(target => visit(target, [...path, file]))
  }
  expect(files.flatMap(file => visit(file, []))).toEqual([])
})
