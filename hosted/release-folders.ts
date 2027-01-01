import { randomUUID } from 'node:crypto'
import { cp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { NimbaError } from '../src/errors.js'
import { installsDir, openRelease } from '../src/publisher/release.js'

/**
 * Keep a release in the site's own folder, where the worker finds it. `fill` writes the release into a new folder,
 * and `openRelease` checks each file against the digests in the release. Returns the folder that it stays in.
 */
export async function keepRelease(releasesDir: string, fill: (folder: string) => Promise<void>): Promise<string> {
  const incoming = join(releasesDir, `incoming-${randomUUID()}`)
  try {
    await fill(incoming)
    const { digest } = await openRelease(incoming).catch((error: unknown) => {
      throw error instanceof NimbaError ? error : new NimbaError('RELEASE_INVALID', 'This site cannot read the release. Check that release.json is at its top.')
    })
    const folder = join(releasesDir, digest)
    // The same release can be there already, when it is offered or was refused before.
    await rename(incoming, folder).catch(async error => { await openRelease(folder).catch(() => { throw error }) })
    return folder
  } finally {
    await rm(incoming, { recursive: true, force: true })
  }
}

/** Keep a copy of a release folder, without the logs of the installs that were run from it. */
export async function keepCopy(releasesDir: string, folder: string): Promise<string> {
  const release = await openRelease(folder)
  return keepRelease(releasesDir, to => cp(release.directory, to, { recursive: true, filter: path => path !== installsDir(release) }))
}
