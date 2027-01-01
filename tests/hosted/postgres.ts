import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { migrate, openDatabase, readSchema } from '../../hosted/database.js'

const bin = process.env.PG_BIN ?? join(userInfo().homedir, '.local/opt/pg17/pgsql/bin')
const run = promisify(execFile)

/** A real PostgreSQL 17 in a temporary folder, with Nimba's tables. */
export async function startPostgres() {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-pg-'))
  await run(join(bin, 'initdb'), ['-D', directory, '-U', 'nimba', '-A', 'trust', '-E', 'UTF8', '--no-sync'])
  const port = await freePort()
  // The test client only uses TCP. Linux runners cannot write to the system socket directory.
  const options = `-p ${port} -h 127.0.0.1 -F -c unix_socket_directories=`
  const log = join(directory, 'server.log')
  // pg_ctl drops administrator privileges on Windows. The server must not inherit pipes from the test.
  const start = spawn(join(bin, 'pg_ctl'), ['-D', directory, '-o', options, '-l', log, '-w', 'start'], { stdio: 'ignore' })
  const [code] = await once(start, 'exit')
  if (code !== 0) throw new Error(await readFile(log, 'utf8').catch(() => 'PostgreSQL did not start.'))
  const database = openDatabase(`postgres://nimba@127.0.0.1:${port}/postgres`)
  await migrate(database, await readSchema())
  return {
    database,
    async stop() {
      await database.end()
      await run(join(bin, 'pg_ctl'), ['-D', directory, '-m', 'fast', '-w', 'stop'])
      await rm(directory, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}
