import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { private: internal, scripts, devDependencies, ...manifest } = JSON.parse(readFileSync('package.json', 'utf8'))
const version = process.argv[2] ?? manifest.version
if (version !== manifest.version && !/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error('Expected the project version or a beta version')
const stage = mkdtempSync(join(tmpdir(), 'nimba-beta-'))
try {
  for (const path of manifest.files) cpSync(path, join(stage, path), { recursive: true })
  const readme = readFileSync('README.md', 'utf8')
    .replace(/Install \[Nimba v.*? with Node.js/, 'Install with Node.js')
    .replace(/npm install -g --ignore-scripts https:\/\/github.com\/Nimba-Solutions\/nimba\/releases\/download\/[^\n]+/, 'npm install -g @nimba/dev')
    .replaceAll('](docs/', '](https://github.com/Nimba-Solutions/nimba/blob/main/docs/')
  writeFileSync(join(stage, 'README.md'), readme)
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    ...manifest, name: '@nimba/dev', version,
    homepage: 'https://nimba.dev',
    repository: 'github:Nimba-Solutions/nimba',
    publishConfig: { access: 'public', tag: version.includes('-beta.') ? 'beta' : 'latest' },
  }, null, 2))
  execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--silent', '--pack-destination', process.cwd()],
    { cwd: stage, stdio: 'inherit', windowsHide: true })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
