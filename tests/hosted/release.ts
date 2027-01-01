import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addRelease } from '../../hosted/catalog.js'
import type { Database } from '../../hosted/database.js'
import { setRecord } from '../../hosted/records.js'
import { Project } from '../../src/project.js'
import { records, type Received } from '../server.js'

/** Assigns a permission set and then runs Apex. */
const twoSteps = `
      1: { task: assign_permission_sets, options: { api_names: Sales }, ui_options: { name: Give you access } }
      2: { task: execute_anon, options: { apex: 'Setup.run();' }, ui_options: { name: Set up the sales team } }`

/** Publish a release in a temporary folder. */
export async function publishRelease(version: string, steps = twoSteps) {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  await writeFile(join(directory, 'sfdx-project.json'), '{}')
  await writeFile(join(directory, 'nimba.yml'), `
flows:
  setup:
    steps:${steps}
`)
  const folder = join(directory, 'release')
  await (await Project.load(directory)).publish('setup', version, folder)
  return { folder, remove: () => rm(directory, { recursive: true, force: true }) }
}

/** Publish a release and offer it to customers. */
export async function offerRelease(db: Database, version: string, steps = twoSteps, options: Parameters<typeof addRelease>[3] = {}) {
  const published = await publishRelease(version, steps)
  await setRecord(db, 'products/sales-setup', { title: 'Sales Setup', description: 'Gets a sales team <started>.' })
  const { digest } = await addRelease(db, 'sales-setup', published.folder, options)
  return { digest, ...published }
}

/** What an org answers to the steps of that release. */
export function answerSteps({ path, soql, body }: Received): unknown {
  if (path.endsWith('/executeAnonymous')) return { compiled: true, success: true, line: -1, column: -1 }
  if (soql?.includes('FROM User')) return records({ Id: '005A', Username: 'admin@example.com' })
  if (soql?.includes('FROM PermissionSetAssignment')) return records()
  if (soql) return records({ Id: '0PSa', Name: 'Sales', NamespacePrefix: null })
  return body.records.map(() => ({ id: '0Pa', success: true, errors: [] }))
}
