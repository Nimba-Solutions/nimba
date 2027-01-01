import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const repo = 'Nimba-Solutions/nimba'
const exact = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/
const checksum = /^[0-9a-f]{64}$/i
const asset = version => 'nimba-' + version + '.tgz'

function run(program, args, cwd) {
  const env = { ...process.env }
  if (program === 'npm') {
    delete env.GH_TOKEN
    delete env.GITHUB_TOKEN
  }
  // Windows npm.cmd requires a shell. All arguments are constants or validated versions.
  const windows = process.platform === 'win32' && program === 'npm'
  try {
    return execFileSync(windows ? 'cmd.exe' : program, windows ? ['/d', '/s', '/c', 'npm.cmd', ...args] : args,
      { cwd, env, windowsHide: true, timeout: 300_000, maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch {
    throw new Error(program === 'gh' ? 'Check gh authentication and read access to ' + repo + '.'
      : 'Check npm, registry access and write access to the global npm prefix.')
  }
}

function compare(a, b) {
  const parts = version => exact.exec(version).slice(1).map(n => n === undefined ? Infinity : Number(n))
  const left = parts(a)
  const right = parts(b)
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

function temporary(work) {
  const dir = mkdtempSync(join(tmpdir(), 'nimba-release-'))
  try { return work(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function checkRelease(current, version, execute = run) {
  if (version !== undefined && !exact.test(version)) throw new Error('Choose an exact version without the v prefix.')
  const path = 'repos/' + repo + '/releases' + (version ? '/tags/v' + version : '?per_page=100')
  const result = temporary(dir => execute('gh', ['api', '--hostname', 'github.com', path], dir))
  const raw = JSON.parse(result)
  const choices = (version ? [raw] : raw).flatMap(release => {
    if (release.draft !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) return []
    const v = release.tag_name.slice(1)
    if (!exact.test(v) || (version && version !== v)) return []
    const item = release.assets?.find(a => a.name === asset(v) && a.state === 'uploaded')
    if (!item) return []
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(item.digest)?.[1]
    return [{ version: v, sha256: digest ?? null }]
  })
  const selected = choices.sort((a, b) => compare(b.version, a.version))[0]
  if (!selected) throw new Error('No matching published Nimba package found.')
  return { installed: current, node: process.versions.node, ...selected,
    newer: current && exact.test(current) ? compare(selected.version, current) > 0 : null,
    release: 'https://github.com/' + repo + '/releases/tag/v' + selected.version }
}

function installed(dir, execute) {
  const prefix = execute('npm', ['root', '--global'], dir)
  const path = join(prefix, 'nimba')
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return null
  if (!info.isDirectory()) throw new Error('Unlink the development copy of Nimba first.')
  const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
  if (manifest.name !== 'nimba' || !exact.test(manifest.version)) throw new Error('Check the existing global Nimba installation.')
  return manifest.version
}

export function install(args, execute = run) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || major === 22 && minor < 18) throw new Error('Use Node.js 22.18 or later.')
  const { values: { version, sha256, preview } } = parseArgs({ args: args.slice(1), options: {
    version: { type: 'string' }, sha256: { type: 'string' }, preview: { type: 'boolean', default: false },
  } })
  const action = args[0]
  if (!['check', 'install', 'update', 'uninstall'].includes(action)) throw new Error('Choose check, install, update or uninstall.')
  const download = action === 'install' || action === 'update'
  if (download && (!exact.test(version) || !checksum.test(sha256)))
    throw new Error('Pin --version and provide the expected SHA-256 with --sha256.')
  if (!download && (sha256 !== undefined || action === 'uninstall' && version !== undefined))
    throw new Error('Only install and update take package pins.')
  return temporary(dir => {
    const current = installed(dir, execute)
    if (action === 'check') return checkRelease(current, version, execute)
    if (action === 'install' && current) throw new Error('Nimba is installed. Choose update.')
    if (action !== 'install' && !current) throw new Error('No global Nimba installation found.')
    const plan = { action, previous: current, version: version ?? null, sha256, preview, node: process.versions.node }
    if (preview) return plan
    const flags = ['--global', '--ignore-scripts', '--no-audit', '--no-fund']
    if (download) {
      const file = asset(version)
      execute('gh', ['release', 'download', 'v' + version, '--repo', 'github.com/' + repo, '--pattern', file], dir)
      const target = join(dir, file)
      if (!lstatSync(target).isFile() || createHash('sha256').update(readFileSync(target)).digest('hex') !== sha256.toLowerCase())
        throw new Error('Nimba checksum mismatch. Installation stopped.')
      const packed = JSON.parse(execute('npm', ['pack', '--dry-run', '--ignore-scripts', '--json', './' + file], dir))
      if (packed.length !== 1 || packed[0].name !== 'nimba' || packed[0].version !== version)
        throw new Error('Package name or version does not match the release.')
      execute('npm', ['install', ...flags, './' + file], dir)
    } else execute('npm', ['uninstall', ...flags, 'nimba'], dir)
    if (installed(dir, execute) !== plan.version) throw new Error('Check the global installation. Its version differs from the requested result.')
    return plan
  })
}

if (import.meta.main) {
  try { console.log(JSON.stringify(install(process.argv.slice(2)), null, 2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
