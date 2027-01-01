import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { noopLogger } from '@db-lyon/flowkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultPolicy, writePolicy } from '../src/salesforce/guards.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { OrgSalesforceCli, SalesforceCli } from '../src/tasks/salesforce-cli.js'
import { localOrg } from './server.js'

let projectDir: string
let close = async (): Promise<unknown> => undefined
beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(projectDir, 'sf.mjs'), `
    import { writeFileSync } from 'node:fs'
    writeFileSync('seen.json', JSON.stringify(process.argv.slice(2)))
    if (process.argv.includes('--fail')) process.exit(1)`)
  await writeFile(join(projectDir, 'sf.cmd'), `@"${process.execPath}" "%~dp0sf.mjs" %*`)
  await writeFile(join(projectDir, 'sf'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/sf.mjs" "$@"`)
  await chmod(join(projectDir, 'sf'), 0o755)
  vi.stubEnv('PATH', projectDir + delimiter + process.env.PATH)
  // Keeps the tests from the Salesforce CLI that this computer may have.
  vi.stubEnv('LOCALAPPDATA', projectDir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await close()
  await rm(projectDir, { recursive: true, force: true })
})

const seen = async () => JSON.parse(await readFile(join(projectDir, 'seen.json'), 'utf8'))
const notStarted = () => expect(seen()).rejects.toMatchObject({ code: 'ENOENT' })
async function dx(options: { command: string; extra?: string }, kind: OrgKind = 'scratch') {
  const { org, close: stop } = await localOrg(() => ({}), { kind, guards: [writePolicy(defaultPolicy, async () => false)] })
  close = stop
  return new OrgSalesforceCli({ projectDir, org, logger: noopLogger }, options).run()
}

it("runs a command against the run's org, and fails when the command does", async () => {
  expect((await dx({ command: 'org display', extra: '--json' })).success).toBe(true)
  expect(await seen()).toEqual(['org', 'display', '--json', '--target-org', 'admin@example.com'])
  await close()
  expect((await dx({ command: 'org display', extra: '--fail' })).success).toBe(false)
})

it('does not start when the user declines changes to the org', async () => {
  expect((await dx({ command: 'org display' }, 'production')).error).toMatchObject({ code: 'WRITE_DECLINED' })
  await notStarted()
})

it.each(['data delete -o other', 'data delete --target-org=other', 'data delete -uother', 'data delete "-o" other'])('refuses "%s", which names another org', async command => {
  expect((await dx({ command })).error).toMatchObject({ code: 'INVALID_OPTIONS' })
  expect((await new SalesforceCli({ projectDir, logger: noopLogger }, { command }).run()).error).toMatchObject({ code: 'INVALID_OPTIONS' })
  await notStarted()
})

it.runIf(process.platform === 'win32')('starts the version that the Salesforce CLI updated itself to, because the launcher of the first one reports failure', async () => {
  const updated = join(projectDir, 'sf', 'client', 'bin')
  await rm(join(projectDir, 'sf'))
  await mkdir(updated, { recursive: true })
  await writeFile(join(updated, 'sf.cmd'), `@"${process.execPath}" "${join(projectDir, 'sf.mjs')}" %*`)
  await writeFile(join(projectDir, 'sf.cmd'), '@exit /b 1')
  expect((await dx({ command: 'version' })).success).toBe(true)
  await close()
  expect((await dx({ command: 'version', extra: '--fail' })).success).toBe(false)
})

it('runs a command that needs no org', async () => {
  expect((await new SalesforceCli({ projectDir, logger: noopLogger }, { command: 'version' }).run()).success).toBe(true)
  expect(await seen()).toEqual(['version'])
})
