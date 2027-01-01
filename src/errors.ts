export type Diagnostic =
  | { code: 'TASK_FAILED' }
  | { code: 'TESTS_FAILED'; test?: string }
  | { code: 'DEPLOY_FAILED'; component?: string; missingSymbol?: string; location?: { path: string; line?: number } }

/** An error the user can act on. `code` is stable; the message is for people. */
export class NimbaError extends Error {
  readonly diagnostic?: Diagnostic[]

  constructor(readonly code: string, message: string, options?: ErrorOptions & { diagnostic?: Diagnostic[] }) {
    super(message, options)
    this.name = 'NimbaError'
    this.diagnostic = options?.diagnostic
  }
}
