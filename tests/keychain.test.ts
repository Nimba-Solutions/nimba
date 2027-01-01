import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { deleteSecret, keychainCommand, readSecret, writeSecret } from '../src/services/keychain.js'

it.each(['win32', 'darwin', 'linux'] as const)('never puts a secret in the arguments or environment of a %s command', platform => {
  const { args, env, input } = keychainCommand(platform, 'write', 'github', 'ghp_secret')
  expect(JSON.stringify([args, env])).not.toMatch(/ghp_secret|6768705f736563726574/)
  expect(input).toMatch(/ghp_secret|6768705f736563726574/)
})

it('refuses a secret a keychain would change, without repeating it', async () => {
  await expect(writeSecret('test', 'two\nlines')).rejects.toMatchObject({ code: 'SECRET_INVALID', message: expect.not.stringContaining('two') })
})

// Six separate PowerShell processes share this deadline. Each call still times out after 30 seconds.
it.runIf(process.platform === 'win32')('stores, replaces, reads and deletes a secret in Windows Credential Manager', async () => {
  const name = `test-${randomUUID()}`
  expect(await readSecret(name)).toBeUndefined()
  try {
    await writeSecret(name, 'first"$secret')
    await writeSecret(name, 'x'.repeat(1280))
    expect(await readSecret(name)).toBe('x'.repeat(1280))
  } finally {
    await deleteSecret(name)
  }
  expect(await readSecret(name)).toBeUndefined()
}, 90_000)
