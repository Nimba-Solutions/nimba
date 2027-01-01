import { basename } from 'node:path'
import { json } from 'node:stream/consumers'
import { draftCommitSubject, recoveryConfig, resolveRecoveryModel } from '@db-lyon/flowkit/recovery'
import { z } from 'zod'
import { hide, redact } from '../services/redact.js'
import { recoveryProvider } from './host.js'
import { enforce } from '../policy.js'

const manifest = z.string()
const selection = z.object({ manifest, bundledModel: z.string().trim().min(1), provider: z.string().optional(), model: z.string().optional(), endpoint: z.string().optional() })
const edit = z.object({ path: z.string(), original: z.string(), content: z.string() })
const subject = z.object({ manifest, override: z.string().trim().optional(), edits: z.array(edit).min(1) })
const completion = z.object({
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string() })).min(1),
  max_tokens: z.number().int().positive().optional(),
})

type Change = { class: string; error: string; line?: number; original?: string; replacement?: string }

/** Only the class, location and a single identifier substitution can leave the runner for the subject. */
function facts({ path, original, content }: z.infer<typeof edit>): Change {
  const name = basename(path)
  if (!/^[A-Za-z]\w{0,79}\.cls$/.test(name)) throw new Error('Expected an Apex class.')
  const fact: Change = { class: name.slice(0, -4), error: 'Apex deployment failed' }
  const before = original.split(/\r?\n/)
  const after = content.split(/\r?\n/)
  if (before.length !== after.length) return fact
  const index = before.findIndex((line, i) => line !== after[i])
  if (index < 0 || before.some((line, i) => i > index && line !== after[i])) return fact
  fact.line = index + 1
  const left = before[index]!
  const right = after[index]!
  for (const match of left.matchAll(/\b[A-Za-z]\w{0,79}\b/g)) {
    const suffix = left.slice(match.index + match[0].length)
    if (!right.startsWith(left.slice(0, match.index)) || !right.endsWith(suffix)) continue
    const replacement = right.slice(match.index, right.length - suffix.length)
    if (/^[A-Za-z]\w{0,79}$/.test(replacement)) {
      return { ...fact, error: 'undefined identifier', original: match[0], replacement }
    }
  }
  return fact
}

function safe(text: string) {
  if (redact(text) !== text || /00D\w{12}|nimba-(?:fix|recovery):/i.test(text)) throw new Error('Sensitive recovery data.')
  return text
}

export async function ciCommand(operation: string | undefined, input: unknown): Promise<string> {
  if (operation === 'settings') {
    enforce('modelData')
    hide(process.env.NIMBA_AI_KEY)
    const { manifest, bundledModel, ...overrides } = selection.parse(input)
    return safe(JSON.stringify(resolveRecoveryModel(recoveryConfig(manifest), overrides, { provider: 'local', model: bundledModel })))
  }
  if (operation === 'limit') {
    const config = recoveryConfig(z.object({ manifest }).parse(input).manifest)
    if (config.enabled === false || config.mode !== 'repair' || config.apply !== 'commit') throw new Error('Commit disabled.')
    return String(config.max_attempts)
  }
  const signal = new AbortController().signal
  if (operation === 'complete') {
    const { messages, max_tokens } = completion.parse(input)
    const provider = recoveryProvider(recoveryConfig(), signal)
    const { text, finishReason } = await provider.complete({ messages, maxTokens: max_tokens, temperature: 0 })
    return safe(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: finishReason ?? 'stop' }] }))
  }
  if (operation === 'subject') {
    const { manifest, edits, override } = subject.parse(input)
    const config = recoveryConfig(manifest)
    const provider = recoveryProvider(config, signal)
    const instructions = override || config.commitInstructions
    if (instructions) safe(instructions)
    const changes = edits.map(facts)
    safe(JSON.stringify(changes))
    const [rename] = changes
    const requiredTerms = !instructions && changes.length === 1 && rename?.original && rename.replacement
      ? [rename.original, rename.replacement] : []
    return safe(await draftCommitSubject({ provider, changes, instructions, scope: 'apex', requiredTerms, signal }))
  }
  throw new Error('Unknown recovery command.')
}

if (import.meta.main) {
  try {
    process.stdout.write(await ciCommand(process.argv[2], await json(process.stdin)))
  } catch {
    process.stderr.write('Nimba recovery command failed.\n')
    process.exitCode = 1
  }
}
