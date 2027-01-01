import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { logInInBrowser } from '../src/orgs/login.js'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'nimba-'))
  // Keeps the tests from the Salesforce CLI that this computer may have.
  vi.stubEnv('LOCALAPPDATA', folder)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(folder, { recursive: true, force: true })
})

/** A stand-in for the Salesforce CLI, started through a .cmd file that names no script, as its Windows installer leaves one. */
async function installSf(answer: object, exitCode = 0) {
  const script = join(folder, 'sf.mjs')
  await writeFile(script, `
    import { writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(join(folder, 'seen.json'))}, JSON.stringify(process.argv.slice(2)))
    console.log(${JSON.stringify(JSON.stringify(answer))})
    process.exitCode = ${exitCode}`)
  await writeFile(join(folder, 'sf.cmd'), `@"${process.execPath}" "${script}" %*`)
  await writeFile(join(folder, 'sf'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"`)
  await chmod(join(folder, 'sf'), 0o755)
  vi.stubEnv('PATH', folder + delimiter + process.env.PATH)
}

it('has the Salesforce CLI log in, without an alias or a default, and returns only the username', async () => {
  // The exit code is wrong now and then, so the answer decides.
  await installSf({ status: 0, result: { username: 'admin@example.com', accessToken: '00D!secret' } }, 1)
  expect(await logInInBrowser('https://acme.my.salesforce.com/')).toBe('admin@example.com')
  expect(JSON.parse(await readFile(join(folder, 'seen.json'), 'utf8'))).toEqual(['org', 'login', 'web', '--json', '--instance-url', 'https://acme.my.salesforce.com'])
})

it('names the failure of the Salesforce CLI, without repeating its output', async () => {
  await installSf({ status: 1, name: 'AuthCodeExchangeError', message: 'refused 00D!secret' }, 1)
  const error = await logInInBrowser('https://login.salesforce.com').catch((error: Error) => error) as Error
  expect(error).toMatchObject({ code: 'LOGIN_FAILED', message: expect.stringContaining('AuthCodeExchangeError') })
  expect(error.message).not.toContain('secret')
})

it('says what to install when the Salesforce CLI is missing', async () => {
  vi.stubEnv('PATH', folder)
  await expect(logInInBrowser('https://login.salesforce.com')).rejects.toMatchObject({ code: 'TOOL_NOT_INSTALLED', message: expect.stringContaining('@salesforce/cli') })
})

it.each(['http://acme.my.salesforce.com', 'https://acme.lightning.force.com', 'acme'])('refuses to log in at %s', async address => {
  await expect(logInInBrowser(address)).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
})
