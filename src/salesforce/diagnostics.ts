import type { Diagnostic } from '../errors.js'
import { redact } from '../services/redact.js'

// Project the structured Salesforce response. Messages, stack traces and IDs stay out.
function identifier(value?: string | null) {
  return !!value && /^[A-Za-z]\w{0,79}$/.test(value) && redact(value) === value
}

export function testFailure(name?: string, method?: string | null): Diagnostic {
  const test = identifier(name) && identifier(method) ? `${name}.${method}` : undefined
  return { code: 'TESTS_FAILED', ...test && { test } }
}

export function componentFailure(name?: string, file?: string, line?: number, problem?: string): Diagnostic {
  const parts = name?.split('.')
  const component = parts && parts.length <= 4 && parts.every(identifier) ? name : undefined
  // MetadataApiDeploy wraps the source in a zip/ folder for singlePackage: false.
  const path = file?.replaceAll('\\', '/').replace(/^zip\//, '')
  const valid = path && path.length <= 256 && path.split('/').every(segment => /^[\w-][\w.-]*$/.test(segment))
    && !/00D[a-z\d]{12}/i.test(path) && redact(path) === path
  const validLine = line !== undefined && Number.isSafeInteger(line) && line > 0 && line <= 10_000_000
  const location = valid ? { path, ...validLine && { line } } : undefined
  const missingSymbol = /^Variable does not exist: ([A-Za-z]\w{0,79})$/.exec(problem ?? '')?.[1]
  return { code: 'DEPLOY_FAILED', ...component && { component }, ...location && { location },
    ...identifier(missingSymbol) && { missingSymbol } }
}
