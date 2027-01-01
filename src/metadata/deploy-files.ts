import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Logger } from '@db-lyon/flowkit'
import type { Org } from '../salesforce/org.js'
import { deployPackage, inTemporaryFolder } from './metadata-api.js'

/** Deploy the files of a metadata-format package, its package.xml included, by path with forward slashes. */
export async function deployFiles(org: Org, files: Iterable<readonly [string, string | Uint8Array]>, logger: Logger): Promise<void> {
  await inTemporaryFolder(async directory => {
    for (const [name, content] of files) {
      const file = join(directory, name)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    await deployPackage(org, directory, logger)
  })
}
