import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { inventory } from '../dist/grounding/catalog.js'
import { aliases } from '../dist/grounding/impact.js'

// Read a Batch dependency-report offline. Never submit source to an external service.
const identifiers = z.array(z.object({ name: z.string(), namespace: z.string().nullable() }))
const format = z.object({
  protocolVersion: z.literal(1), command: z.literal('dependency-report'), ok: z.literal(true),
  result: z.object({ nodes: z.array(z.object({
    name: z.string(), namespace: z.string().nullable(),
    usingIdentifiers: identifiers, implementingIdentifiers: identifiers, extendingIdentifiers: identifiers,
  })) }),
})

const [directory, report] = process.argv.slice(2)
if (!directory || !report) throw Error('Supply a Salesforce DX project and a Batch dependency-report JSON file.')
const input = format.parse(JSON.parse((await readFile(report, 'utf8')).replace(/^\uFEFF/, '')))
const { entries } = await inventory(resolve(directory))
const lookup = aliases(entries)
const classes = entries.filter(e => e.item.type === 'ApexClass')
const names = new Set(classes.map(e => e.item.name.toLowerCase()))
if (names.size !== classes.length) throw Error('Duplicate class names prevent an unambiguous comparison.')
const nodes = input.result.nodes.filter(n => !n.namespace && names.has(n.name.toLowerCase()))
const common = new Set(nodes.map(n => n.name.toLowerCase()))
if (!common.size || common.size !== nodes.length) throw Error('No unique set of shared, unnamespaced Apex classes.')
const actual = new Set()
const baseline = new Set()
const excluded = new Set()

function add(set, source, target) {
  const from = source.toLowerCase()
  const to = target.toLowerCase().split('.')[0]
  if (from === to || !names.has(to)) return
  const key = from + ' -> ' + to
  if (common.has(from) && common.has(to)) set.add(key)
  else excluded.add(key)
}

for (const node of nodes) {
  for (const ref of [...node.usingIdentifiers, ...node.implementingIdentifiers, ...node.extendingIdentifiers]) {
    if (!ref.namespace) add(baseline, node.name, ref.name)
  }
}
for (const { item, evidence } of classes) {
  for (const fact of evidence) {
    const hits = lookup(fact)
    if (hits.length !== 1) continue
    const target = entries[Number(hits[0])].item
    if (target.type === 'ApexClass') add(actual, item.name, target.name)
  }
}
const onlyLocal = [...actual].filter(edge => !baseline.has(edge))
const onlyBaseline = [...baseline].filter(edge => !actual.has(edge))
console.log(JSON.stringify({ localClasses: names.size, sharedClasses: common.size, excludedEdges: excluded.size,
  sharedEdges: actual.size - onlyLocal.length, onlyLocal: onlyLocal.length, onlyBaseline: onlyBaseline.length }))
if (onlyLocal.length || onlyBaseline.length || !actual.size) process.exitCode = 1
