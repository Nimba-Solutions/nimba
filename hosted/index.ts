#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Command, InvalidArgumentError } from 'commander'
import { addToken } from './admin.js'
import { addRelease } from './catalog.js'
import type { Vault } from './connections.js'
import { checkSchema, migrate, openDatabase, readSchema, type Database } from './database.js'
import { cancelInstall } from './installs.js'
import { readInstall, settleInstall, useDevHub } from './operator.js'
import { productPath } from './pages.js'
import { kindNames, listRecords, removeRecord, setRecord } from './records.js'
import { keepCopy } from './release-folders.js'
import { releasePath } from './release-page.js'
import { salesforceLogin } from './salesforce.js'
import { readTest, requestReleaseTests } from './scratch-orgs.js'
import { createSite } from './web.js'
import { runWorker } from './worker.js'

const program = new Command('nimba-publisher').description('Let customers install your releases from a web page.')

program.command('web').description('Serve the website.').action(async () => {
  const [url, db] = [publicUrl(), openDatabase(setting('DATABASE_URL'))]
  await checkSchema(db)
  createSite({ db, publicUrl: url, app: signInApp(url), addressHeader: process.env.CLIENT_IP_HEADER, releasesDir: process.env.RELEASES_DIR })
    .listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1')
})

program.command('worker').description('Finish sign-ins, run installs, make scratch orgs and delete old data.').action(() => withDatabase(async db => {
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())
  const vault: Vault = { app: { ...signInApp(publicUrl()), clientSecret: setting('SALESFORCE_CLIENT_SECRET') }, key: tokenKey() }
  await checkSchema(db)
  await runWorker(db, vault, stop.signal)
}))

program.command('migrate').description('Create the tables, or bring them up to date after an upgrade.').action(() => withDatabase(async db => {
  const applied = await migrate(db, await readSchema())
  console.log(applied ? 'The tables are up to date.' : 'The tables were already up to date.')
}))

program.command('set <path> [fields...]')
  .description('Add or change what customers see, such as `set products/volunteer-app title="Volunteer App"`. A value of @file is read from the file, and an empty one clears the field.')
  .action((path: string, fields: string[]) => withDatabase(async db => {
    show(await setRecord(db, path, Object.fromEntries(await Promise.all(fields.map(readField)))))
    const [kind, slug] = path.split('/')
    if (kind === 'products') console.log(link(productPath(fields.find(field => field.startsWith('slug='))?.slice(5) ?? slug!)))
  }))

program.command('list <path> [filters...]').description(`List records, or show one. The kinds are ${kindNames.join(', ')}. A filter is column=value, since=date or limit=number.`)
  .action((path: string, filters: string[]) => withDatabase(async db => {
    for (const row of await listRecords(db, path, Object.fromEntries(filters.map(splitField)))) show(row)
  }))

program.command('remove <path>').description('Remove a record that nothing uses, such as `remove categories/old`.')
  .action((path: string) => withDatabase(db => removeRecord(db, path)))

program.command('add-release <product> <folder>').description('Offer a published release as a new version of a product.')
  .option('--plan <slug>', "the plan it is, when the release does not say, or to use another (default: the release's own, or install)")
  .option('--beta', 'show the version as a beta, and leave it out of the links to the latest version')
  .option('--unlisted', 'show the version only to people who have its link')
  .action((product: string, folder: string, { plan, beta, unlisted }: { plan?: string; beta?: boolean; unlisted?: boolean }) => withDatabase(async db => {
    const releasesDir = process.env.RELEASES_DIR
    const { digest } = await addRelease(db, product, releasesDir ? await keepCopy(releasesDir, folder) : folder, { plan, beta, listed: !unlisted })
    console.log(`This version: ${link(releasePath(digest))}\nThe latest version: ${link(productPath(product, 'latest'))}`)
  }))

program.command('show-install <install>').description('Show what happened in an install, with the log of each step.')
  .action((id: string) => withDatabase(async db => {
    const { install, events, logs } = await readInstall(db, id)
    show(install)
    for (const { at, event } of events) console.log(`${at.toISOString()}  ${JSON.stringify(event)}`)
    for (const [step, lines] of logs) console.log(`\nLog of step ${step}\n${lines}`)
  }))

program.command('settle <install> <step>').description('Say what happened to a step that stopped partway, and continue the install.')
  .requiredOption('--reason <text>', 'what you found in the org')
  .option('--done', 'the step finished; without this, it runs again')
  .action((install: string, step: string, { reason, done = false }: { reason: string; done?: boolean }) =>
    withDatabase(db => settleInstall(db, install, step, { done, reason })))

program.command('cancel <install>').description('Cancel an install. A step in progress finishes first.').action((id: string) => withDatabase(async db => {
  if (!await cancelInstall(db, id)) throw new Error(`Install ${id} is not in progress.`)
}))

program.command('add-token <name>').description('Make a token for the admin API. It is shown once.')
  .option('--days <number>', 'how long the token works', wholeNumber, 90)
  .action((name: string, { days }: { days: number }) => withDatabase(async db => console.log(await addToken(db, name, days))))

program.command('use-dev-hub <username>').description('Make scratch orgs in the org that this user has signed in to on the site.')
  .action((username: string) => withDatabase(db => useDevHub(db, username)))

program.command('test-releases [product]').description('Install the latest version of each product in a new scratch org, and fail if an install does not finish.')
  .action((product?: string) => withDatabase(async db => {
    const waiting = new Set(await requestReleaseTests(db, product))
    if (!waiting.size) throw new Error('There is nothing to test. A main plan is tested when it has a scratch_definition.')
    while (waiting.size) {
      for (const id of waiting) {
        const result = await readTest(db, id)
        if (!result) continue
        waiting.delete(id)
        const { product: name, version, status, message } = result
        console.log(`${status === 'done' ? 'Passed' : 'Failed'}: ${name} ${version}${status !== 'done' && message ? `\n${message}` : ''}`)
        if (status !== 'done') process.exitCode = 1
      }
      if (waiting.size) await sleep(5_000)
    }
  }))

const show = (record: object) => console.log(JSON.stringify(record, null, 2))

function splitField(text: string): [string, string] {
  const at = text.indexOf('=')
  if (at < 1) throw new Error(`Write ${text} as name=value.`)
  return [text.slice(0, at), text.slice(at + 1)]
}

const pictures: Record<string, string> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif', '.webp': 'webp', '.ico': 'x-icon' }

async function readField(text: string): Promise<[string, string]> {
  const [name, value] = splitField(text)
  if (!value.startsWith('@')) return [name, value]
  const bytes = await readFile(value.slice(1))
  const type = pictures[extname(value).toLowerCase()]
  return [name, type ? `data:image/${type};base64,${bytes.toString('base64')}` : bytes.toString('utf8').trim()]
}

function wholeNumber(text: string): number {
  if (!/^[1-9]\d{0,4}$/.test(text)) throw new InvalidArgumentError('Use a whole number.')
  return Number(text)
}

function setting(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name}.`)
  return value
}

function publicUrl(): URL {
  const url = new URL(setting('PUBLIC_URL'))
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new Error('PUBLIC_URL must start with https://.')
  return url
}

const link = (path: string) => new URL(path, publicUrl()).href

const signInApp = (url: URL) =>
  ({ clientId: setting('SALESFORCE_CLIENT_ID'), redirectUri: new URL('/oauth/callback', url).href, loginUrl: salesforceLogin })

function tokenKey(): Buffer {
  const key = Buffer.from(setting('TOKEN_KEY'), 'base64')
  if (key.length !== 32) throw new Error('TOKEN_KEY must be 32 random bytes in base64.')
  return key
}

async function withDatabase(work: (db: Database) => Promise<unknown>) {
  const db = openDatabase(setting('DATABASE_URL'))
  try {
    await work(db)
  } finally {
    await db.end()
  }
}

program.parseAsync().catch((error: Error) => {
  console.error(error.message)
  process.exitCode = 1
})
