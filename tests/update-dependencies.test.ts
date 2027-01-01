import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noopLogger, type Logger } from '@db-lyon/flowkit'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Project } from '../src/project.js'
import type { OrgKind } from '../src/salesforce/requests.js'
import { UpdateDependencies } from '../src/tasks/update-dependencies.js'
import { localOrg, records } from './server.js'
import { deployAnswer, deployedFiles, isDeploy } from './soap.js'

type Repository = { files: Record<string, string>; release?: { tag: string; name: string; message: string }; beta?: { tag: string; message: string } }
const ids = { base: '04t000000000001AAA', app: '04t000000000002AAA' }
const manifest = '<Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>*</members><name>ApexClass</name></types><version>64.0</version></Package>'

let github: Server
let origin: string
let repositories: Record<string, Repository>
let tokens: Set<string | undefined>
let close = async (): Promise<unknown> => undefined

beforeEach(async () => {
  vi.stubEnv('GITHUB_TOKEN', 'from the environment')
  repositories = {}
  tokens = new Set()
  github = createServer(async (request, response) => {
    tokens.add(request.headers.authorization)
    const [, name, path] = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(request.url!) ?? []
    const found = repositories[name ?? '']
    const release = found?.release
    const answers: Record<string, unknown> = {
      ...release && {
        'releases/latest': { tag_name: release.tag, name: release.name },
        [`releases/tags/${encodeURIComponent(release.tag)}`]: { tag_name: release.tag, name: release.name },
        [`git/ref/tags/${encodeURIComponent(release.tag)}`]: { object: { sha: 'tagged', type: 'tag' } },
        'git/tags/tagged': { object: { sha: 'commit', type: 'commit' }, message: release.message },
      },
      ...found?.beta && {
        'releases?per_page=100&page=1': [
          { tag_name: release?.tag, name: release?.name, published_at: '2026-01-01T00:00:00Z' },
          { tag_name: found.beta.tag, name: 'Beta', published_at: '2026-02-01T00:00:00Z' },
        ],
        [`git/ref/tags/${encodeURIComponent(found.beta.tag)}`]: { object: { sha: 'tagged-beta', type: 'tag' } },
        'git/tags/tagged-beta': { object: { sha: 'commit', type: 'commit' }, message: found.beta.message },
      },
      ...found && { 'commits/HEAD': { sha: 'head' } },
    }
    if (found && path?.startsWith('zipball/')) {
      const zip = new JSZip()
      for (const [file, content] of Object.entries(found.files)) zip.file(`root-${path.slice(8)}/${file}`, content)
      return void response.end(await zip.generateAsync({ type: 'nodebuffer' }))
    }
    if (!path || !answers[path]) response.statusCode = 404
    response.end(JSON.stringify(answers[path ?? ''] ?? {}))
  })
  await new Promise<void>(ready => github.listen(0, '127.0.0.1', ready))
  origin = `http://127.0.0.1:${(github.address() as AddressInfo).port}`
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await close()
  await new Promise(done => github.close(done))
})

/** What each write put in the org: a package version ID, or the deployed files. */
async function update(dependencies: object[], options: object = {}, logger = noopLogger, kind: OrgKind = 'scratch') {
  let created = ''
  const server = await localOrg(request => {
    if (request.path.includes('/Soap/')) return deployAnswer(request)
    if (request.soql?.includes('InstalledSubscriberPackage') || request.soql?.includes("'IN_PROGRESS'")) return records()
    if (request.soql) return records({ Id: created, Status: 'SUCCESS', Errors: null })
    created = '0Hf'
    return { id: created, success: true, errors: [] }
  }, { kind })
  close = server.close
  // The deploy library asks for these, and only the connection of @salesforce/core has them.
  Object.assign(server.org.connection, {
    retrieveMaxApiVersion: async () => '64.0', getApiVersion: () => '64.0', getAuthInfoFields: () => ({}), getUsername: () => 'admin@example.com',
  })
  const result = await new UpdateDependencies({ projectDir: '.', org: server.org, logger } as never, { dependencies, ...options } as never).run()
  const writes = server.received.filter(request => request.body && (isDeploy(request) || !request.path.includes('/Soap/')))
  const installed = await Promise.all(writes.map(async request => isDeploy(request) ? deployedFiles(request) : request.body.SubscriberPackageVersionKey))
  return { result, installed }
}

const app = (): Repository => ({
  release: { tag: 'release/2.0', name: '2.0', message: `version_id: ${ids.app}\npackage_type: 2GP` },
  files: {
    'cumulusci.yml': `project: { package: { name: App, namespace: app }, dependencies: [{ github: '${origin}/o/base' }] }`,
    'unpackaged/pre/first/package.xml': manifest,
    'unpackaged/pre/skipped/package.xml': manifest,
    'unpackaged/post/last/package.xml': manifest,
    'unpackaged/post/last/classes/A.cls': '%%%NAMESPACE%%%Thing',
  },
})
const base = (): Repository => ({
  release: { tag: 'release/1.0', name: '1.0', message: `version_id: ${ids.base}\npackage_type: 2GP` },
  files: { 'nimba.yml': 'project: { package: { name: Base, namespace: base } }' },
})

it('installs what a repository needs first, and nothing twice', async () => {
  repositories = { 'o/app': app(), 'o/base': base() }
  const { result, installed } = await update([
    { github: `${origin}/o/app`, tag: 'release/2.0', skip: 'unpackaged/pre/skipped' }, { github: `${origin}/o/base` }, { version_id: ids.base },
  ], { github_token: 'secret' })
  expect(result.error).toBeUndefined()
  expect(installed).toEqual([
    ids.base, { 'package.xml': expect.any(String) }, ids.app, { 'package.xml': expect.any(String), 'classes/A.cls': 'app__Thing' },
  ])
  expect(tokens).toEqual(new Set(['Bearer secret']))
})

it('publishes each dependency as a step with the version it has now', async () => {
  repositories = { 'o/app': app(), 'o/base': base() }
  const directory = await mkdtemp(join(tmpdir(), 'nimba-'))
  try {
    await writeFile(join(directory, 'nimba.yml'), `
project: { dependencies: [{ github: '${origin}/o/app', skip: [unpackaged/pre/skipped] }] }
flows: { setup: { steps: { 1: { task: update_dependencies, when: org_config.scratch, options: { security_type: PUSH } } } } }`)
    const project = await Project.load(directory)
    const { steps, conditions, files } = await project.publish('setup', '1.0.0', join(directory, 'release'))
    const settings = { security_type: 'PUSH', name_conflict_resolution: 'Block', activate_remote_site_settings: true }
    expect(steps.map(({ path, ui_options, classPath, options }) => [path, ui_options?.name, classPath, options])).toEqual([
      ['1/1', 'Base 1.0', 'nimba.InstallPackage', { name: `${origin}/o/base 1.0`, version: ids.base, ...settings }],
      ['1/2', 'App first', 'nimba.Deploy', { path: 'dependencies/1/2', unmanaged: true }],
      ['1/3', 'App 2.0', 'nimba.InstallPackage', { name: `${origin}/o/app 2.0`, version: ids.app, ...settings }],
      ['1/4', 'App last', 'nimba.Deploy', { path: 'dependencies/1/4', unmanaged: false, namespace_inject: 'app' }],
    ])
    expect(conditions).toEqual({ 1: 'org_config.scratch' })
    expect(Object.keys(files)).toEqual(['dependencies/1/2/package.xml', 'dependencies/1/4/classes/A.cls', 'dependencies/1/4/package.xml'])

    // A release that fails to publish leaves nothing behind.
    repositories = {}
    await expect(project.publish('setup', '2.0.0', join(directory, 'next'))).rejects.toThrow()
    await expect(stat(join(directory, 'next'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('deploys the source of a repository without a release, and one folder of another', async () => {
  repositories = {
    'o/plain': { files: { 'cumulusci.yml': 'project: {}', 'src/package.xml': manifest, 'src/classes/Plain.cls': 'plain' } },
    'o/parts': { files: { 'part/package.xml': manifest, 'part/classes/Part.cls': 'part', 'other/package.xml': manifest } },
  }
  const { installed } = await update([{ github: `${origin}/o/plain` }, { github: `${origin}/o/parts`, subfolder: 'part' }])
  expect(installed).toMatchObject([{ 'classes/Plain.cls': 'plain' }, { 'classes/Part.cls': 'part' }])
})

it.each<[object, string, OrgKind?]>([
  [{ include_beta: true }, ids.app],
  [{ include_beta: false, resolution_strategy: 'include_beta' }, ids.base],
  [{ prefer_2gp_from_release_branch: false, resolution_strategy: 'commit_status', prefix_feature: 'feature/' }, ids.base],
  [{}, ids.base],
  // A beta never goes into an org that is kept, whatever the project calls the strategy.
  [{ resolution_strategy: 'ours', dependency_resolutions: { resolution_strategies: { ours: ['latest_beta', 'latest_release'] } } }, ids.base, 'production'],
])('installs the version that %o asks for', async (options, expected, kind) => {
  repositories = { 'o/base': { ...base(), beta: { tag: 'beta/1.1', message: `version_id: ${ids.app}\npackage_type: 2GP` } } }
  const { result, installed } = await update([{ github: `${origin}/o/base` }], options, noopLogger, kind)
  expect(result.error).toBeUndefined()
  expect(installed).toEqual([expected])
})

it.each(['3.1', '1.0'])('reads the version %s without quotes in another repository, and warns about it', async version => {
  repositories = { 'o/app': { files: { 'cumulusci.yml': `project: { dependencies: [{ namespace: base, version: ${version} }] }`, 'src/package.xml': manifest } } }
  const warnings: string[] = []
  const logger: Logger = { ...noopLogger, warn: (message: unknown) => { warnings.push(String(message)) }, child: () => logger }
  const { result, installed } = await update([{ github: `${origin}/o/app` }], { packages_only: true }, logger)
  expect(result.error).toBeUndefined()
  expect(installed).toMatchObject([{ 'installedPackages/base.installedPackage': expect.stringContaining(`<versionNumber>${version}<`) }])
  expect(warnings).toEqual([expect.stringContaining('has no quotes')])
})

it('explains an empty dependency list without writing to the org', async () => {
  const info = vi.fn()
  const logger: Logger = { ...noopLogger, info, child: () => logger }
  const { result, installed } = await update([], {}, logger)
  expect(result.success).toBe(true)
  expect(installed).toEqual([])
  expect(info).toHaveBeenCalledWith('No dependencies were specified.', { summary: 'No dependencies' })
})

it('lists what it is about to install, with each ID in the format that the options say', async () => {
  repositories = { 'o/parts': { files: { 'part/package.xml': manifest } } }
  const logged: string[] = []
  const logger: Logger = { ...noopLogger, info: (message: unknown) => { logged.push(String(message)) }, child: () => logger }
  await update([{ version_id: ids.base, package_name: 'Base' }, { github: `${origin}/o/parts`, ref: 'main', subfolder: 'part' }], { base_package_url_format: 'https://example.com/{}' }, logger)
  expect(logged).toContain('Resolving 2 dependencies with the production strategy.')
  expect(logged).toContain(`Install order\n  1  Base · https://example.com/${ids.base}\n  2  ${origin}/o/parts/part at main (source)`)
  expect(logged).toContain('Installing Base.')
  expect(logged).toContain('Installed Base.')
})

it('leaves out ignored dependencies and, when asked, source', async () => {
  repositories = { 'o/app': app(), 'o/base': base() }
  const info = vi.fn()
  const logger: Logger = { ...noopLogger, info, child: () => logger }
  const { installed } = await update([{ github: `${origin}/o/app` }], { ignore_dependencies: [{ github: `${origin}/o/base` }], packages_only: true }, logger)
  expect(installed).toEqual([ids.app])
  expect(info).toHaveBeenCalledWith('Skipped 3 source dependencies because packages_only is enabled.', { summary: '3 skipped' })
})

it('sends the token to no host that only another repository names', async () => {
  repositories = { 'o/app': app(), 'o/base': base() }
  repositories['o/app']!.files['cumulusci.yml'] = `project: { dependencies: [{ github: '${origin.replace('127.0.0.1', 'localhost')}/o/base' }] }`
  await update([{ github: `${origin}/o/app` }], { github_token: 'secret', packages_only: true })
  expect(tokens).toEqual(new Set(['Bearer secret', undefined]))
})

it.each([
  ['a dependency it does not understand', [{ namespace: 'x' }], 'INVALID_DEPENDENCY'],
  ['a missing release', [{ version_id: ids.app }, { github: 'o/base', tag: 'nope' }], 'RELEASE_NOT_FOUND'],
  ['a repository that needs itself', [{ version_id: ids.app }, { github: 'o/loop' }], 'DEPENDENCY_CYCLE'],
  ['a missing installation key', [{ version_id: ids.app }, { version_id: ids.base, password_env_name: 'NIMBA_NO_SUCH_KEY' }], 'PASSWORD_REQUIRED'],
])('installs nothing when it meets %s', async (_name, dependencies, code) => {
  repositories = { 'o/base': base(), 'o/loop': { files: { 'cumulusci.yml': `project: { dependencies: [{ github: '${origin}/o/loop' }] }` } } }
  const { result, installed } = await update(dependencies.map(entry => 'github' in entry ? { ...entry, github: `${origin}/${entry.github}` } : entry))
  expect(result.error).toMatchObject({ code })
  expect(installed).toEqual([])
})
