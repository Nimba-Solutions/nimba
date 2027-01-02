import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const name = z.string().trim().min(1)
const check = z.strictObject({
  project: name, component: name, type: name,
  move: z.array(name).min(1), exclude: z.array(name).default([]),
  evidence: z.array(z.strictObject({
    reference: name, kind: name, line: z.int().positive(), resolution: name,
  })).min(1),
})
if (!process.argv[2]) throw new Error('Supply a JSON file with project paths and expected dependencies.')
const path = resolve(process.argv[2])
const cases = z.array(check).min(1).parse(JSON.parse(await readFile(path, 'utf8')))
const cli = resolve(import.meta.dirname, '../dist/cli/index.js')
let verified = 0
for (const [i, item] of cases.entries()) {
  const start = performance.now()
  const { stdout } = await promisify(execFile)(process.execPath,
    [cli, 'metadata', 'dependencies', '--plan', '--json', '--type', item.type, '--', item.component],
    { cwd: resolve(dirname(path), item.project), windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
  const { seeds, nodes, edges, plan } = JSON.parse(stdout)
  const actual = new Set(nodes.filter(n => plan.move.includes(n.id)).map(n => n.name))
  const missing = item.evidence.filter(expected => !edges.some(edge =>
    seeds.includes(edge.from) && Object.entries(expected).every(([k, v]) => edge[k] === v)))
  const errors = item.move.filter(n => !actual.has(n)).length + item.exclude.filter(n => actual.has(n)).length
  verified += item.evidence.length - missing.length
  console.log({ case: i + 1, ms: Math.round(performance.now() - start), missing: missing.length, boundaryErrors: errors })
  if (missing.length || errors) process.exitCode = 1
}
console.log({ verified, expected: cases.reduce((count, item) => count + item.evidence.length, 0) })
