import { styleText } from 'node:util'

export function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

const colors = { title: ['bold'], active: ['cyan'], muted: ['dim'], ok: ['green'], warn: ['yellow'], fail: ['bold', 'red'] } as const
export type Tone = keyof typeof colors

export function paint(tone: Tone, text: string, stream: NodeJS.WriteStream = process.stderr) {
  const color = stream.isTTY ? stream.hasColors() : process.env.GITHUB_ACTIONS === 'true' && stream === process.stderr
  return color && !process.env.NO_COLOR && process.env.TERM !== 'dumb'
    ? styleText([...colors[tone]], text, { validateStream: false }) : text
}
