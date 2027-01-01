import { stripVTControlCharacters } from 'node:util'
import type { RunEvent, Step } from './run-events.js'
import { LiveRun } from './live-run.js'
import { duration, paint, type Tone } from './run-style.js'

type Active = Extract<RunEvent, { event: 'step.start' }>
type End = Extract<RunEvent, { event: 'step.end' }>

export class RunTerminal {
  private readonly stack: (Active & { summary?: string })[] = []
  private readonly live?: LiveRun
  private clock = ''

  constructor(private mode: 'default' | 'quiet' | 'verbose', private save?: (line: string) => void) {
    if (!save && process.stderr.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb' && mode === 'default') this.live = new LiveRun()
  }

  private paint(tone: Tone, text: string) {
    return this.save ? text : paint(tone, text)
  }

  clear() { this.live?.clear() }

  private get width() {
    return this.save ? 95 : process.env.GITHUB_ACTIONS === 'true' ? 84 : Math.min(process.stderr.columns || 96, 110) - 1
  }

  private line(text = '', end = '') {
    const left = text && this.clock + text
    const space = this.width - stripVTControlCharacters(left + end).length
    const row = left + (end ? ' '.repeat(Math.max(2, space)) + this.paint('muted', end) : '')
    if (this.save) this.save(stripVTControlCharacters(row))
    else process.stderr.write(row + '\n')
  }

  render(event: RunEvent, now: Date) {
    this.clock = this.mode === 'verbose' ? this.paint('muted', now.toTimeString().slice(0, 8) + '  ') : ''
    if (event.event === 'recovery') {
      if (this.mode === 'quiet' && !['applied', 'stopped'].includes(event.phase)) return
      this.clear()
      const labels = { diagnosing: 'Diagnosing', diagnosed: 'Diagnosis', verifying: 'Verifying',
        applied: 'Fix applied', retrying: 'Retrying', stopped: 'Recovery stopped' }
      const tone = event.phase === 'stopped' ? 'warn' : event.phase === 'applied' ? 'ok' : 'active'
      this.line(this.paint(tone, '  ' + labels[event.phase]) + ' · ' + event.task, 'Attempt ' + event.attempt)
      if (event.summary) this.line('    ' + event.summary)
      for (const file of event.files ?? []) this.line(this.paint('muted', '    ' + file))
      return
    }
    if (this.live) {
      this.live.render(event)
      if (event.event !== 'run.end') return
    }
    switch (event.event) {
      case 'plan':
        if (this.mode === 'verbose') this.line(event.steps.map(step => step.name).join(' → '))
        break
      case 'run.start':
        if (this.mode !== 'quiet') this.line(`${this.paint('title', event.project)}  /  ${this.paint('active', event.name)}`)
        break
      case 'org':
        if (this.mode !== 'quiet') this.line(this.paint('muted', [...new Set([event.name, event.kind,
          ...this.mode === 'verbose' ? [event.orgId, event.username] : []])].join(' · ')))
        break
      case 'message': this.message(event); break
      case 'step.start': this.start(event); break
      case 'step.end': this.end(event); break
      case 'run.end': {
        const counts = Object.entries(event.counts).filter(([, n]) => n).map(([label, n]) => `${n} ${label}`)
        const ignored = event.counts.ignored > 0
        const mark = !event.success ? '×' : ignored ? '!' : '✓'
        const status = event.success ? 'Completed' : 'Failed'
        const label = this.mode === 'quiet' ? event.name + '  ·  ' : ''
        const summary = counts.length && (event.success || event.counts.failed) ? counts.join(' · ') : status
        this.line(this.paint(!event.success ? 'fail' : ignored ? 'warn' : 'ok', `${mark} ${label}${summary}`), duration(event.durationMs))
      }
    }
  }

  private label(step: Step) {
    const number = step.path && (!step.depth || this.mode === 'verbose') ? this.paint('muted', step.path + '  ') : ''
    return number + (step.kind === 'flow' ? this.paint('title', step.name) : step.name)
  }

  private start(step: Active) {
    this.stack.push({ ...step })
    if (this.mode === 'quiet' || !step.path && this.mode === 'default') return
    const indent = '   '.repeat(step.depth)
    if (step.kind === 'flow') {
      if (!step.depth) this.line()
      this.line(indent + this.label(step))
    } else if (this.mode === 'verbose') this.line(indent + this.paint('active', '◉ ') + this.label(step), step.classPath)
  }

  private message(event: Extract<RunEvent, { event: 'message' }>) {
    const { level, message } = event
    const current = this.stack.at(-1)
    if (current && event.summary && current.path === event.path && !message.toLowerCase().includes(event.summary.toLowerCase())) {
      current.summary = event.appendSummary && current.summary ? current.summary + ' · ' + event.summary : event.summary
    }
    const important = level === 'warn' || level === 'error'
    if (!important && (this.mode === 'quiet' || (level !== 'info' && this.mode !== 'verbose'))) return
    const indent = '   '.repeat(this.stack.length)
    for (const line of message.split(/\r?\n/)) {
      this.line(indent + (important ? this.paint(level === 'warn' ? 'warn' : 'fail', (level === 'warn' ? '! ' : '× ') + line)
        : level === 'info' ? line : this.paint('muted', line)))
    }
  }

  private end(step: End) {
    const active = this.stack[step.depth]
    this.stack.length = step.depth
    this.clear()
    const failure = step.status === 'failed' || step.status === 'ignored'
    if (!failure && (this.mode === 'quiet' && step.depth || !step.path && step.status === 'done')) return
    if (step.kind === 'flow' && step.status === 'done' && this.mode === 'default') return
    const indent = '   '.repeat(step.depth)
    const mark = failure ? this.paint(step.status === 'ignored' ? 'warn' : 'fail', '× ')
      : step.status === 'skipped' ? this.paint('muted', '– ') : this.paint('ok', '✓ ')
    const suffix = step.status === 'ignored' ? '  ·  ignored failure' : step.status === 'skipped' ? '  ·  skipped'
      : step.attempts && step.attempts > 1 ? `  ·  ${step.attempts} attempts` : ''
    const left = indent + mark + this.label(step)
    const summary = step.status === 'done' && this.mode !== 'verbose' ? active?.summary : undefined
    const time = step.status === 'skipped' ? '' : duration(step.durationMs)
    const width = stripVTControlCharacters(left).length
    const column = Math.max(width + 2, Math.min(36, Math.floor(this.width * 0.46)))
    const fits = summary && column + summary.length + suffix.length + time.length + 2 <= this.width
    const inline = fits ? ' '.repeat(column - width) + summary : ''
    this.line(left + this.paint('muted', inline + suffix), time)
    if (summary && !fits) this.line(indent + '   ' + this.paint('muted', summary))
    if (step.status === 'failed' && active && this.mode !== 'verbose') {
      const location = [step.depth ? step.path : undefined, active.classPath].filter(Boolean).join(' · ')
      if (location) this.line(indent + '  ' + this.paint('muted', location))
    }
    if (step.reason && (step.status === 'ignored' || this.mode === 'verbose' && step.status === 'skipped')) {
      this.line(indent + '  ' + this.paint(failure ? 'warn' : 'muted', step.reason))
    }
  }
}
