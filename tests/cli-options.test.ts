import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { assign, assignStep, flowOptions, readOptions, type Typed } from '../src/cli/options.js'
import { Project } from '../src/project.js'

it('gives a typed value the type that the option declares', () => {
  const typed = ['text=1.0', 'text2=true', 'text3="a b"', 'maybe=null', 'list=a,b', 'list2=["a"]', 'either=64.0', 'number=1.0', 'flag=true', 'unknown=3'].reduce<Typed>((options, pair) => assign(pair, options), {})
  const string = { type: 'string' as const }
  expect(readOptions(typed, {
    text: string, text2: string, text3: string, maybe: { type: ['string', 'null'] }, list: { type: ['string', 'array'] }, list2: { type: ['string', 'array'] },
    either: { type: ['string', 'number'] }, number: { type: 'number' }, flag: { type: 'boolean' },
  })).toEqual({ text: '1.0', text2: 'true', text3: '"a b"', maybe: null, list: 'a,b', list2: ['a'], either: '64.0', number: 1, flag: true, unknown: 3 })
})

it('reads the options of a flow by the task of each step, also in a nested flow', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  try {
    await writeFile(join(directory, 'nimba.yml'), 'flows: { inner: { steps: { 1: { task: install_managed } } }, outer: { steps: { 1: { task: push_list }, 2: { flow: inner } } } }')
    const runner = await (await Project.load(directory)).runner()
    const typed = ['push_list.version=1.0', '1.dry_run=true', '2/1.version=2.0', 'gone.version=3.0'].reduce<Record<string, Typed>>((steps, pair) => assignStep(pair, steps), {})
    expect(await flowOptions(runner, 'outer', typed)).toEqual({ push_list: { version: '1.0' }, 1: { dry_run: true }, '2/1': { version: '2.0' }, gone: { version: '3.0' } })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
