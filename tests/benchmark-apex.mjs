import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { sourceFiles } from '../dist/grounding/files.js'
import { parse } from '../dist/grounding/parse.js'

// Annotate every reference of the selected kinds within each inclusive interval.
// Empty annotations are negative controls. Keep private examples outside the checkout.
const label = z.tuple([z.int().positive(), z.string(), z.string(), z.string()])
const sample = z.strictObject({
  path: z.string().regex(/\.(cls|trigger)$/i),
  start: z.int().positive(), end: z.int().positive(),
  kinds: z.array(z.string()).min(1), types: z.array(z.string()).min(1),
  expected: z.array(label),
})
const suite = z.array(z.strictObject({ project: z.string(), samples: z.array(sample).min(1) })).min(1)

function score(item, body, index, seen) {
  const { path, start, end, types, kinds } = item
  if (!body || start > end || end > body.split(/\r\n?|\n/).length) throw Error('Check source and line range for sample ' + index)
  const [unit] = parse(path, body)
  if (!unit || unit.incomplete) throw Error('Incomplete parse in sample ' + index)
  const includes = ([line, kind, type]) => line >= start && line <= end && types.includes(type) && kinds.includes(kind)
  const key = row => JSON.stringify(row).toLowerCase()
  const expected = new Set(item.expected.filter(includes).map(key))
  if (expected.size !== item.expected.length) throw Error('Duplicate or out-of-scope label in sample ' + index)
  for (const type of types) for (const kind of kinds) {
    const scope = JSON.stringify([path, type, kind])
    const ranges = seen.get(scope) ?? []
    if (ranges.some(([a, b]) => start <= b && end >= a)) throw Error('Overlapping samples at ' + index)
    ranges.push([start, end])
    seen.set(scope, ranges)
  }
  const actual = new Set((unit.evidence ?? []).map(e => [e.line, e.kind, e.targetType, e.reference]).filter(includes).map(key))
  const missing = [...expected].filter(k => !actual.has(k))
  const extra = [...actual].filter(k => !expected.has(k))
  if (missing.length || extra.length) {
    process.exitCode = 1
    const lines = values => values.map(value => JSON.parse(value)[0])
    console.error({ sample: index, missingLines: lines(missing), unexpectedLines: lines(extra) })
  }
  return { tp: expected.size - missing.length, fp: extra.length, fn: missing.length }
}

if (!process.argv[2]) throw Error('Supply a JSON file with independently annotated Apex references.')
const file = resolve(process.argv[2])
const cases = suite.parse(JSON.parse(await readFile(file, 'utf8')))
for (const [i, { project, samples }] of cases.entries()) {
  const paths = new Set(samples.map(item => item.path))
  const { files } = await sourceFiles(resolve(dirname(file), project), path => paths.has(path))
  const seen = new Map()
  const total = { tp: 0, fp: 0, fn: 0 }
  for (const [j, item] of samples.entries()) {
    const counts = score(item, files.get(item.path), [i + 1, j + 1].join('.'), seen)
    for (const field of Object.keys(total)) total[field] += counts[field]
  }
  const { tp, fp, fn } = total
  console.log({ project: i + 1, files: files.size, samples: samples.length, ...total,
    precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null })
}
