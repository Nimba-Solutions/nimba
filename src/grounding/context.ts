import { gitFileHistory } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { enforce } from '../policy.js'
import { throwIfCancelled } from '../salesforce/guards.js'
import { sensitiveSource } from '../services/redact.js'
import type { History, MetadataItem } from './query.js'

export async function history(directory: string, target: MetadataItem, limit: number, signal?: AbortSignal): Promise<History> {
  enforce('scripts', directory)
  try {
    const commits = await gitFileHistory(directory, target.paths, limit + 1, signal)
    return { scope: 'git-history', target, truncated: commits.length > limit,
      commits: commits.slice(0, limit).map(({ id, date, subject }) => ({
        id, date, subject: sensitiveSource(subject) ? '[hidden]' : subject.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300),
      })) }
  } catch {
    throwIfCancelled(signal)
    throw new NimbaError('METADATA_HISTORY', 'Check that Git is installed and the project has a readable commit history.')
  }
}
