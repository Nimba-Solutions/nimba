import * as patch from '@db-lyon/flowkit/patch'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { sensitiveSource } from '../services/redact.js'

export { assertHead, type Excerpt } from '@db-lyon/flowkit/patch'

const apexClass = /^force-app\/main\/default\/classes\/[A-Za-z]\w{0,79}\.cls$/
const maxFileBytes = 32 * 1024
const maxFiles = 5
const testClass = /\bisTest\b|\btestMethod\b/i
const edits: patch.PatchPolicy = {
  maxFiles,
  maxBytes: maxFiles * maxFileBytes,
  maxChangedLines: 200,
  allowPath: path => apexClass.test(path) && !sensitiveSource(path),
  allowContent: (_, text) => Buffer.byteLength(text) <= maxFileBytes
    && !testClass.test(text) && !/@generated|auto[- ]?generated/i.test(text) && !sensitiveSource(text),
}

/** The verifier needs every class, including tests. Reject projects with any other metadata. */
export async function readApexProject(source: string, head: string): Promise<Map<string, string>> {
  const files = await patch.readTree(source, head, 'force-app', {
    maxFiles: 256,
    maxBytes: 2 * 1024 * 1024,
    allowPath: path => apexClass.test(path.replace(/-meta\.xml$/, '')),
    allowContent: () => true,
  })
  for (const path of files.keys()) {
    const counterpart = path.endsWith('.cls') ? path + '-meta.xml' : path.replace(/-meta\.xml$/, '')
    if (!files.has(counterpart)) throw new NimbaError('INCOMPLETE_APEX_PROJECT', 'Each Apex class needs a matching metadata file.')
  }
  return files
}

export async function readExcerpts(source: string, head: string, locations: { path: string; line?: number }[]): Promise<patch.Excerpt[]> {
  // The compiler can report a dependent test at the failing implementation's line number.
  const files = await patch.readExcerpts(source, head, locations.map(({ path }) => ({ path })), {
    ...edits, allowContent: (path, text) => testClass.test(text) || edits.allowContent(path, text),
  })
  const allowed = files.filter(file => edits.allowContent(file.path, file.text))
  if (!allowed.length || allowed.some(file => locations.some(loc => loc.path === file.path &&
    loc.line !== undefined && (loc.line < 1 || loc.line > file.lastLine)))) {
    throw new NimbaError('NO_APEX_SOURCE', 'The cited locations must identify an eligible Apex implementation.')
  }
  return allowed
}

/** Keep the full blobs for local patch verification. Only show the model lines near each diagnostic. */
export function modelExcerpts(files: patch.Excerpt[], locations: { path: string; line?: number }[]): patch.Excerpt[] {
  return files.map(file => {
    const cited = locations.flatMap(loc => loc.path === file.path && loc.line ? [loc.line] : [])
    if (!cited.length) throw new NimbaError('NO_APEX_SOURCE', 'Automatic fixes require a compiler line number.')
    const firstLine = Math.max(1, Math.min(...cited) - 8)
    const lastLine = Math.min(file.lastLine, Math.max(...cited) + 8)
    const text = file.text.split('\n').slice(firstLine - 1, lastLine).join('\n')
    if (lastLine - firstLine > 32 || Buffer.byteLength(text) > 4096) {
      throw new NimbaError('NO_APEX_SOURCE', 'The compiler diagnostics span too much source for an automatic fix.')
    }
    return { ...file, firstLine, lastLine, text }
  })
}

export function assertVisibleEdits(visible: patch.Excerpt[], candidate: unknown) {
  const { edits } = z.object({ edits: z.array(z.object({ path: z.string(), firstLine: z.number(), lastLine: z.number() })) }).parse(candidate)
  for (const edit of edits) {
    if (!visible.some(file => file.path === edit.path && edit.firstLine >= file.firstLine && edit.lastLine <= file.lastLine))
      throw new NimbaError('RECOVERY_PROPOSAL', 'The proposed edit extends beyond the supplied Apex excerpt.')
  }
}

export function applyEdits(excerpts: patch.Excerpt[], candidate: unknown, head: string): Map<string, string> {
  return patch.applyEdits(excerpts, candidate, head, edits)
}

export function makePatch(head: string, excerpts: patch.Excerpt[], candidate: unknown): string {
  return patch.makePatch(head, excerpts, candidate, edits)
}
