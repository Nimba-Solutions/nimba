import { openInViewer } from '../services/viewer.js'

export async function openBrowser(url: string) {
  try {
    await openInViewer(url)
  } catch {
    // The original error holds the login URL, so it is not passed on.
    throw new Error('Cannot open a browser. Print the login URL with --url-only.')
  }
}
