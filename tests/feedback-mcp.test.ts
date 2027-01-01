import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, it } from 'vitest'

it('lets owners queue local reports over MCP and hides feedback in plan mode', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-feedback-mcp-'))
  const cwd = join(home, 'workspace')
  const env = { ...getDefaultEnvironment(), HOME: home, USERPROFILE: home }
  const command = process.execPath
  const entry = resolve('dist/cli/index.js')
  const cli = (...args: string[]) => promisify(execFile)(command, [entry, ...args], { cwd, env, windowsHide: true })
  try {
    await mkdir(cwd)
    await writeFile(join(cwd, 'nimba.yml'), 'tasks: {}')
    await cli('feedback', 'mode', 'defer')
    for (const access of ['plan', 'owner']) {
      const client = new Client({ name: 'feedback-test', version: '1' })
      try {
        await client.connect(new StdioClientTransport({ command, args: [entry, 'mcp', '--access', access], cwd, env, stderr: 'ignore' }))
        const names = (await client.listTools()).tools.map(t => t.name)
        expect(names.includes('feedback')).toBe(access === 'owner')
        if (access === 'plan') continue
        const report = { kind: 'failure', title: 'Step failed', body: 'List the failing task.' }
        for (const action of ['preview', 'queue']) {
          const result = await client.callTool({ name: 'feedback', arguments: { action, report } })
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
        }
      } finally { await client.close() }
    }
    expect(JSON.parse((await cli('feedback', 'list')).stdout)).toMatchObject([{ kind: 'failure', status: 'queued' }])
  } finally {
    await cli('daemon', 'stop').catch(() => {})
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 90_000)
