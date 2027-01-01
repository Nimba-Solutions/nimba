import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { RunApex } from '../src/tasks/run-apex.js'
import { localOrg } from './server.js'

let directory: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'nimba-')) })
afterEach(async () => { await close(); await rm(directory, { recursive: true, force: true }) })

async function run(options: ConstructorParameters<typeof RunApex>[1]) {
  const server = await localOrg(() => ({ compiled: true, success: true, line: -1, column: -1 }))
  close = server.close
  const result = await new RunApex({ projectDir: directory, org: server.org, logger: noopLogger }, options).run()
  return { result, sent: server.received.map(request => request.apex) }
}

it('runs a file and then the apex option, with its tokens filled in', async () => {
  await writeFile(join(directory, 'setup.apex'), "%%%NAMESPACE_DOT%%%Setup.run('%%%PARAM_1%%%');")
  const { sent } = await run({ path: 'setup.apex', apex: 'done();', param1: 'x', namespace_inject: 'smpl', managed: true })
  expect(sent).toEqual(["smpl.Setup.run('x');\ndone();"])
})

it('runs nothing when it does not know which namespace a token means', async () => {
  const { result, sent } = await run({ apex: '%%%NAMESPACE%%%Setup.run();' })
  expect(result.error).toMatchObject({ code: 'INVALID_OPTIONS' })
  expect(sent).toEqual([])
})
