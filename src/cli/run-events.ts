import type { Diagnostic } from '../errors.js'
import type { RecoveryEvent } from '../recovery/task.js'
import type { FlowOutputs } from './flow-outputs.js'

export type Step = { kind: 'task' | 'flow'; name: string; path: string; depth: number }
export type Level = 'info' | 'warn' | 'error' | 'debug' | 'verbose'
export type RunEvent =
  | RecoveryEvent
  | { event: 'plan'; name: string; steps: Step[] }
  | { event: 'run.start'; kind: Step['kind']; project: string; name: string; org?: string }
  | { event: 'org'; name: string; username: string; kind: string; orgId: string }
  | (Step & { event: 'step.start'; classPath?: string; interactive?: boolean })
  | (Step & { event: 'step.end'; status: 'done' | 'skipped' | 'ignored' | 'failed'; durationMs: number; reason?: string; attempts?: number; diagnostic?: Diagnostic[] })
  | { event: 'message'; level: Level; message: string; progress?: number; path?: string; summary?: string; appendSummary?: boolean }
  | { event: 'run.end'; name: string; success: boolean; durationMs: number; error?: string; data?: unknown; outputs?: FlowOutputs;
      counts: { done: number; skipped: number; failed: number; ignored: number } }
