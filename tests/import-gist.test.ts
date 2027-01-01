import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { Command } from 'commander'
import { expect, it, vi } from 'vitest'
import { importCommands } from '../src/cli/import.js'

it('posts only the Markdown report and keeps the local result if GitHub refuses the gist', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  const url = 'https://gist.github.com/example/123'
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    requests.push(await text(request))
    response.statusCode = requests.length === 1 ? 403 : 201
    response.end(JSON.stringify({ html_url: url }))
  })
  try {
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test server port')
    const send = fetch
    vi.stubEnv('GITHUB_TOKEN', 'test-token')
    vi.stubGlobal('fetch', (endpoint: string, options: RequestInit) => {
      expect(endpoint).toBe('https://api.github.com/gists')
      expect(options.method).toBe('POST')
      return send(`http://127.0.0.1:${address.port}`, options)
    })
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    await writeFile(join(directory, 'cumulusci.yml'), `
tasks:
  zip: { class_path: tasks.zip.Zip, options: { path: private-folder } }
  ghp_exampletoken: { class_path: tasks.other.Other }
flows:
  setup: { steps: { 1: { task: zip } } }
`)
    const run = (...flags: string[]) => {
      const program = new Command()
      importCommands(program)
      return program.parseAsync(['import', directory, '--gist', '--json', ...flags], { from: 'user' })
    }
    await expect(run()).rejects.toMatchObject({ code: 'GITHUB_FAILED' })
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({ written: true, incomplete: ['setup'] })
    expect(await readFile(join(directory, 'nimba.yml'), 'utf8')).toContain('private-folder')
    await run('--dry-run')
    expect(JSON.parse(String(output.mock.calls[1]![0]))).toMatchObject({ written: false, gistUrl: url })
    const payload = JSON.parse(requests[1]!)
    expect(payload.public).toBe(false)
    expect(Object.keys(payload.files)).toEqual(['nimba-import.md'])
    expect(payload.files['nimba-import.md'].content).toContain('### task zip')
    expect(payload.files['nimba-import.md'].content).toContain('### flow setup')
    expect(requests.join('')).not.toMatch(/private-folder|ghp_exampletoken|test-token/)
    expect(requests.join('')).not.toContain(JSON.stringify(directory).slice(1, -1))
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    server.close()
    await rm(directory, { recursive: true, force: true })
  }
})
