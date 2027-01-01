import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import JSZip from 'jszip'
import { NimbaError } from '../errors.js'
import { steadyFetch } from '../network.js'

/** Write every file of a zip into `directory`. `strip` drops that many leading folders from each path. */
export async function unpack(zip: ArrayBuffer, directory: string, strip = 0) {
  const { files } = await JSZip.loadAsync(zip)
  for (const file of Object.values(files)) {
    if (file.dir) continue
    const target = resolve(directory, file.name.split('/').slice(strip).join('/'))
    if (!target.startsWith(resolve(directory) + sep)) throw new NimbaError('INVALID_ARCHIVE', `The archive holds a file outside itself: ${file.name}.`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, await file.async('nodebuffer'))
  }
}

export async function download(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const response = await steadyFetch(url, { headers })
  if (!response.ok) throw new NimbaError('DOWNLOAD_FAILED', `${new URL(url).host} answered ${response.status} for ${new URL(url).pathname}.`)
  return response
}
