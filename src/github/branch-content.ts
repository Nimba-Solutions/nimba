import { createHash } from 'node:crypto'
import { NimbaError } from '../errors.js'
import type { Repository } from './repository.js'

/** The contents of files, by path in the repository. */
export type Files = ReadonlyMap<string, Buffer>
type Entry = { path: string; mode: string; type: string; sha: string }
export type BranchChanges = {
  added: string[]; updated: string[]; deleted: string[]
  /** The commit the branch is on, which a new commit follows. */
  head: string
  /** Commit the changes, and move the branch to the new commit. Returns that commit. */
  commit(message: string): Promise<string>
}

/**
 * What has to change for a branch to hold these files and nothing else. A hidden file, such as .gitignore, only
 * replaces one that the branch has. Nothing is written until `commit` runs.
 */
export async function changesTo(repository: Repository, branch: string, files: Files): Promise<BranchChanges> {
  const branchPath = `heads/${encodeURIComponent(branch)}`
  const reference = await repository.get<{ object: { sha: string } }>(`git/ref/${branchPath}`)
  if (!reference) throw new NimbaError('BRANCH_NOT_FOUND', `${repository.url} has no branch ${branch}.`)
  const { sha: head } = reference.object
  const { tree: base } = await repository.need<{ tree: { sha: string } }>(`git/commits/${head}`)
  const { tree, truncated } = await repository.need<{ tree: Entry[]; truncated: boolean }>(`git/trees/${base.sha}?recursive=1`)
  // The files that GitHub left out would stay on the branch, and nobody would know.
  if (truncated) throw new NimbaError('REPOSITORY_TOO_LARGE', `GitHub cannot list every file of ${branch} in ${repository.url} at once, so its content cannot be replaced.`)

  const current = new Map(tree.filter(({ type }) => type !== 'tree').map(entry => [entry.path, entry]))
  const deleted = [...current.keys()].filter(path => !files.has(path))
  const updated = [...current].filter(([path, { sha }]) => files.has(path) && blobId(files.get(path)!) !== sha).map(([path]) => path)
  const added = [...files.keys()].filter(path => !current.has(path) && !/(^|\/)\.[^/]*$/.test(path))

  const entry = async (path: string) => {
    const content = files.get(path)!
    const { mode = '100644' } = current.get(path) ?? {}
    const text = content.toString('utf8')
    // GitHub takes text in the list of files. Anything else has to be there first.
    if (Buffer.from(text).equals(content)) return { path, mode, type: 'blob', content: text }
    const { sha } = await repository.post<{ sha: string }>('git/blobs', { content: content.toString('base64'), encoding: 'base64' })
    return { path, mode, type: 'blob', sha }
  }

  return {
    added, updated, deleted, head,
    async commit(message) {
      const changes: object[] = deleted.map(path => ({ path, mode: current.get(path)!.mode, type: current.get(path)!.type, sha: null }))
      for (const path of [...updated, ...added]) changes.push(await entry(path))
      const { sha: newTree } = await repository.post<{ sha: string }>('git/trees', { base_tree: base.sha, tree: changes })
      const { sha: commit } = await repository.post<{ sha: string }>('git/commits', { message, tree: newTree, parents: [head] })
      await repository.patch(`git/refs/${branchPath}`, { sha: commit })
      return commit
    },
  }
}

/** The name git gives to a file's content. */
const blobId = (content: Buffer) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
