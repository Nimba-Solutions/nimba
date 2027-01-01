import { stripVTControlCharacters } from 'node:util'
import { redact } from '../services/redact.js'
import type { RunEvent, Step } from './run-events.js'
import { duration, paint } from './run-style.js'

type Row = Step & {
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'ignored'
  summary?: string
  elapsed?: number
  reason?: string
  children: Row[]
  messages: string[]
  shell?: boolean
}
const pending = (step: Step): Row => ({ ...step, status: 'pending', children: [], messages: [] })
const clean = (value: string) => stripVTControlCharacters(redact(value)).replace(/[\r\n\t]/g, ' ')

// The CLI handles the exit code and stack separately from the visible error.
const displayed = new Set<string>()
export function displayedFailure(error: unknown) {
  return error instanceof Error && displayed.has(error.message.replace(/:\s*$/, '.'))
}

/** Only the current plan is repainted. Prompts and command output stay in scrollback. */
export class LiveRun {
  private rows: Row[] = []
  private stack: Row[] = []
  private lines = 0
  private progress?: number
  private message = ''
  private columns = 0

  clear() {
    if (this.lines) {
      if (this.columns === process.stderr.columns) process.stderr.write(`\r\x1b[${this.lines}A\x1b[J`)
      this.lines = 0
    }
  }

  private target(depth: number) {
    return this.stack[depth - 1]?.children ?? this.rows
  }

  private step(event: Extract<RunEvent, { event: 'step.start' | 'step.end' }>) {
    const group = this.target(event.depth)
    let row = group.find(item => item.path === event.path && item.name === event.name)
    if (!row) {
      row = pending(event)
      group.push(row)
    }
    this.message = ''
    this.progress = undefined
    if (event.event === 'step.start') {
      this.stack[event.depth] = row
      row.status = 'running'
      row.summary = undefined
      row.reason = undefined
      row.shell = event.classPath === 'nimba.Shell' || event.interactive
      row.messages = []
    } else {
      this.stack.length = event.depth
      row.status = event.status
      row.elapsed = event.durationMs
      row.reason = event.reason
      if (event.status === 'skipped') row.summary = event.reason?.startsWith('Condition') ? 'Condition not met' : 'Skipped'
      if (event.status === 'ignored') row.summary = 'Ignored failure'
    }
  }

  render(event: RunEvent) {
    const active = this.stack.at(-1)
    switch (event.event) {
      case 'run.start':
        displayed.clear()
        this.write(`${paint('active', '◆ ' + event.name)}  ${paint('muted', event.project)}`, new Date().toTimeString().slice(0, 8))
        return
      case 'org':
        this.message = ''
        this.clear()
        this.write(paint('muted', [...new Set([event.name, event.kind, event.username, event.orgId])].join(' · ')))
        return
      case 'plan':
        if (active) active.children = event.steps.map(pending)
        else {
          this.clear()
          this.rows = event.steps.map(pending)
        }
        break
      case 'message':
        if (event.level === 'verbose' || event.level === 'debug') return
        if (event.level !== 'info' || active?.shell || !this.stack.length && this.rows.length) {
          this.clear()
          this.write(event.level === 'info' ? event.message : event.level === 'warn'
            ? paint('warn', '! ' + event.message) : paint('fail', '× ' + event.message))
          if (active && !active.shell) this.draw()
          return
        }
        if (active) {
          if (event.summary) active.summary = event.appendSummary && active.summary ? active.summary + ' · ' + event.summary : event.summary
          active.messages.push(event.message)
          if (active.messages.length > 4) active.messages.shift()
        }
        this.message = clean(event.message)
        this.progress = event.progress
        break
      case 'step.start':
      case 'step.end':
        this.step(event)
        if (this.stack.at(-1)?.shell) { this.clear(); return }
        break
      case 'run.end':
        this.clear()
        if (this.rows.length) this.write(this.frame(true).join('\n'))
        return
    }
    this.draw()
  }

  private get width() { return Math.max(20, Math.min(process.stderr.columns || 96, 108) - 2) }

  private write(line: string, end = '') {
    process.stderr.write(line + (end ? ' '.repeat(Math.max(2, this.width - stripVTControlCharacters(line).length - end.length)) + paint('muted', end) : '') + '\n')
  }

  private draw() {
    this.clear()
    this.columns = process.stderr.columns
    const frame = this.frame(false)
    const limit = Math.max(1, (process.stderr.rows || 24) - 3)
    const at = frame.findLastIndex(line => line.includes('◉') || line.includes('━'))
    const start = Math.max(0, Math.min(frame.length - limit, at - limit + 3))
    const visible = frame.slice(start, start + limit).map(line => {
      const text = stripVTControlCharacters(line)
      const wide = /[^\u0020-\u007e\u00a0-\u024f\u2000-\u27ff]/u.test(text)
      if (text.length <= this.width && !wide) return line
      return Array.from(text).slice(0, wide ? Math.floor(this.width / 2) : this.width).join('')
    })
    if (visible.length) this.write(visible.join('\n'))
    this.lines = visible.length
  }

  private frame(final: boolean) {
    const lines: string[] = []
    const visit = (row: Row) => {
      if (!row.depth && row.status !== 'pending') lines.push('')
      lines.push(this.label(row, final))
      const indent = '   '.repeat(row.depth + 1)
      if (row === this.stack.at(-1) && this.message) {
        if (this.progress !== undefined) {
          const p = Math.max(0, Math.min(1, this.progress))
          const size = Math.max(4, Math.min(60, this.width - indent.length - 7))
          const done = Math.round(size * p)
          lines.push(indent + paint('active', '━'.repeat(done)) + paint('muted', '─'.repeat(size - done)) + `  ${Math.round(p * 100)}%`)
        }
        lines.push(indent + paint('muted', this.message.slice(0, Math.max(1, this.width - indent.length))))
      }
      if (final || row.status !== 'done') row.children.forEach(visit)
      if (row.reason && ['failed', 'ignored'].includes(row.status) && !row.children.some(c => c.status === 'failed')) {
        if (final) displayed.add(row.reason)
        const reason = redact(row.reason)
        const details = [...new Set(row.messages.slice(-2).filter(message => !reason.includes(message))), reason]
        for (const line of details.join('\n').split(/\r?\n/)) lines.push(indent + paint('fail', '┃ ') + line)
      }
    }
    if (this.rows.length) {
      lines.push(paint('muted', '─'.repeat(this.width)))
      this.rows.forEach(visit)
      if (final) lines.push('', paint('muted', '─'.repeat(this.width)))
    } else if (!final && this.message) lines.push(paint('active', '◉ ') + this.message.slice(0, this.width - 2))
    return lines
  }

  private label(row: Row, final: boolean) {
    const { status, depth, kind } = row
    const number = !depth && row.path ? row.path.padStart(2, '0') + '  ' : ''
    const prefix = '   '.repeat(depth) + paint('muted', number)
    const symbols = { pending: '○ ', running: '◉ ', done: '✓ ', failed: '× ', ignored: '! ', skipped: '– ' }
    const tones = { pending: 'muted', running: 'active', done: 'ok', failed: 'fail', ignored: 'warn', skipped: 'muted' } as const
    const icon = final && kind === 'flow' && status === 'done' ? '' : paint(tones[status], symbols[status])
    const name = clean(row.name)
    const title = status === 'done' ? kind === 'flow' ? paint('title', name) : name : paint(tones[status], name)
    const left = prefix + icon + title
    const used = stripVTControlCharacters(left).length
    const count = row.children.filter(c => c.status !== 'pending').length
    const end = status === 'running' ? row.children.length ? `${count}/${row.children.length} steps` : 'Running'
      : row.elapsed !== undefined && status !== 'skipped' ? duration(row.elapsed) : ''
    const col = Math.max(used + 2, Math.floor(this.width * 0.46))
    const summary = row.summary && col + row.summary.length + end.length + 2 <= this.width ? ' '.repeat(col - used) + row.summary : ''
    return left + paint('muted', summary + (end ? ' '.repeat(Math.max(2, this.width - used - summary.length - end.length)) + end : ''))
  }
}
