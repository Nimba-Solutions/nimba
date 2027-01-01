/** Secrets that this process has read. */
const known = new Set<string>()
const hidden = '[hidden]'

/** Keep a secret out of what `redact` returns. A secret that is a JSON object is hidden value by value. */
export function hide(secret: string | undefined): void {
  if (!secret) return
  const values: unknown[] = [secret]
  try {
    const parsed: unknown = JSON.parse(secret)
    if (typeof parsed === 'object' && parsed !== null) values.push(parsed)
  } catch { /* plain text */ }
  // A shorter value would also hide ordinary words.
  for (const value of values) {
    if (typeof value === 'string' && value.length >= 6) known.add(value)
    if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) values.push(child)
    }
  }
}

const patterns: [RegExp, string][] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[^]*?(-----END [^-]*-----|$)/g, hidden],
  // Salesforce: a login file URL, a session ID, a browser login, and an OAuth token.
  [/force:\/\/\S+/g, hidden],
  [/\b00D\w{12,15}(?:!|%21)[\w.]+/g, hidden],
  [/https?:\/\/\S*(?:frontdoor\.jsp|singleaccess|[?&](?:sid|otp|code|access_token)=)\S*/gi, hidden],
  [/\b5Aep\w[\w.]+/g, hidden],
  [/\b(?:gh[a-z]_|github_pat_)\w+/g, hidden],
  [/\bsk-[\w-]{16,}/g, hidden],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, hidden],
  // The user name and password in an address.
  [/(https?:\/\/)[^\s/@]+@/g, `$1${hidden}@`],
  [/\b(bearer|basic)\s+[\w.~+/!=-]{6,}/gi, `$1 ${hidden}`],
  [/(["']?[\w-]*(?:password|passwd|secret|token|api_?key|private_?key)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}&]+)/gi, `$1${hidden}`],
]

/** The text without the secrets that this process has read, and without anything that looks like one. */
export function redact(text: string): string {
  let clean = text
  for (const secret of [...known].sort((a, b) => b.length - a.length)) clean = clean.replaceAll(secret, hidden)
  for (const [pattern, replacement] of patterns) clean = clean.replace(pattern, replacement)
  return clean
}

/** Reject sensitive text at the model boundary without rewriting local paths or Git object IDs. */
export function sensitiveSource(text: string): boolean {
  return redact(text) !== text || /00D[a-z\d]{12}|[\w.+-]+@[\w.-]+\.\w+|(?:[a-z]:[\\/]Users[\\/]|\/(?:home|Users)\/)[^\\/\s]+/i.test(text)
}
