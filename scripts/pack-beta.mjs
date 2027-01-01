import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { private: internal, scripts, devDependencies, ...manifest } = JSON.parse(readFileSync('package.json', 'utf8'))
const version = process.argv[2] ?? manifest.version
if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error('Expected a beta version such as 0.2.0-beta.1')
const stage = mkdtempSync(join(tmpdir(), 'nimba-beta-'))
try {
  for (const path of manifest.files) cpSync(path, join(stage, path), { recursive: true })
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    ...manifest, name: '@nimba/cli', version,
    repository: 'github:Nimba-Solutions/nimba',
    publishConfig: { access: 'public', tag: 'beta' },
  }, null, 2))
  execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--silent', '--pack-destination', process.cwd()],
    { cwd: stage, stdio: 'inherit', windowsHide: true })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
