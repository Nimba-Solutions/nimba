import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkRelease, install, type Execute } from '../scripts/install.mjs'

const version = '0.1.0-beta.23'
const bytes = Buffer.from('test package')
const digest = createHash('sha256').update(bytes).digest('hex')
const pins = ['--version', version, '--sha256', digest]
const release = (v: string) => ({ tag_name: 'v' + v, draft: false,
  assets: [{ name: 'nimba-' + v + '.tgz', state: 'uploaded', digest: 'sha256:' + digest }] })
let folder: string
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'installer fixture ')) })
afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

function fixture(name = 'nimba') {
  const manifest = { name, version }
  const root = join(folder, 'nimba')
  const run: Execute = (program, args, cwd) => {
    if (program === 'gh' && args[0] === 'release') {
      expect(args).toEqual(['release', 'download', 'v' + version, '--repo', 'github.com/Nimba-Solutions/nimba', '--pattern', 'nimba-' + version + '.tgz'])
      writeFileSync(join(cwd, args.at(-1)!), bytes)
      return ''
    }
    expect(program).toBe('npm')
    if (args[0] === 'root') return folder
    expect(args).toContain('--ignore-scripts')
    if (args[0] === 'pack') return JSON.stringify([manifest])
    expect(args).toContain('--global')
    if (args[0] === 'install') {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
    } else if (args[0] === 'uninstall') rmSync(root, { recursive: true })
    else throw new Error('Unexpected invocation')
    return ''
  }
  return vi.fn(run)
}

it('checks published assets by numeric version, skips drafts and handles missing digests', () => {
  const execute = vi.fn(() => JSON.stringify([
    release('0.1.0-beta.9'), release(version), { ...release('3.0.0'), draft: true }, release('invalid'),
    { ...release('2.0.0'), assets: [] },
  ]))
  expect(checkRelease('0.1.0-beta.9', undefined, execute)).toMatchObject({ version, sha256: digest, newer: true })
  const stable = release('0.1.0')
  stable.assets[0]!.digest = ''
  expect(checkRelease(version, '0.1.0', () => JSON.stringify(stable))).toMatchObject({ newer: true, sha256: null })
  expect(() => checkRelease(version, version, () => JSON.stringify(stable))).toThrow(/No matching/)
})

it('rejects missing or unsafe pins before starting any process', () => {
  const execute = fixture()
  for (const value of ['latest', '1', '../bad', '^1.0.0', '0.0.1&dir', '1.2.3-beta.05']) {
    expect(() => checkRelease(null, value, execute)).toThrow()
    expect(() => install(['install', '--version', value, '--sha256', digest], execute)).toThrow()
  }
  expect(() => install(['install', '--version', version], execute)).toThrow()
  expect(execute).not.toHaveBeenCalled()
})

it('previews without downloading and preserves preferences on install, update and uninstall', () => {
  const execute = fixture()
  const preferences = join(folder, 'settings.json')
  writeFileSync(preferences, 'keep')
  expect(install(['install', ...pins, '--preview'], execute)).toMatchObject({ preview: true })
  expect(execute.mock.calls.map(call => call[1][0])).toEqual(['root'])
  install(['install', ...pins], execute)
  expect(() => install(['install', ...pins], execute)).toThrow(/update/)
  expect(install(['update', ...pins], execute)).toMatchObject({ previous: version, version })
  expect(install(['uninstall'], execute)).toMatchObject({ previous: version, version: null })
  expect(readFileSync(preferences, 'utf8')).toEqual('keep')
  expect(execute.mock.calls.every(([, , dir]) => !existsSync(dir))).toBe(true)
})

it('checks archive integrity before npm reads it and checks package identity before install', () => {
  const execute = fixture('unexpected')
  expect(() => install(['install', '--version', version, '--sha256', '0'.repeat(64)], execute)).toThrow(/checksum/)
  expect(execute.mock.calls.map(call => call[1][0])).toEqual(['root', 'release'])
  expect(() => install(['install', ...pins], execute)).toThrow(/name or version/)
  expect(execute.mock.calls.some(call => call[1][0] === 'install')).toBe(false)
  expect(execute.mock.calls.every(([, , dir]) => !existsSync(dir))).toBe(true)
})
