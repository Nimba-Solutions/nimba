import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { NimbaError } from '../src/errors.js'
import type { View } from './html.js'

/** `data` is what a page says, for `/api`. An answer without a view is only data. */
export type Answer = { status: number; view: View; data?: unknown } | { status: number; data: unknown }
  | { redirect: string; cookie?: string; permanent?: boolean } | { file: string | Buffer; type: string; keep?: boolean }

const asset = (name: string) => readFileSync(join(import.meta.dirname, 'assets', name), 'utf8')
export const assets: Record<string, Answer> = {
  '/app.js': { file: asset('app.js'), type: 'text/javascript' },
  '/style.css': { file: asset('style.css'), type: 'text/css' },
}
const headers = {
  'cache-control': 'no-store',
  // Browsers hold `form-action` to redirects too, and a My Domain can redirect to the customer's own sign-in site.
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; "
    + "frame-ancestors 'none'; form-action 'self' https:",
  // `no-referrer` would make browsers hide the origin that every change is checked against.
  'referrer-policy': 'same-origin',
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
}

export function send(response: ServerResponse, answer: Exclude<Answer, { view: View }> | { status: number; page: string }) {
  if ('redirect' in answer) {
    return response.writeHead(answer.permanent ? 308 : 303, { ...headers, location: answer.redirect, ...answer.cookie && { 'set-cookie': answer.cookie } }).end()
  }
  if ('file' in answer) {
    return response.writeHead(200, { ...headers, ...answer.keep && { 'cache-control': 'public, max-age=31536000, immutable' }, 'content-type': answer.type }).end(answer.file)
  }
  if ('page' in answer) return response.writeHead(answer.status, { ...headers, 'content-type': 'text/html; charset=utf-8' }).end(answer.page)
  response.writeHead(answer.status, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(answer.data))
}

const cookieName = '__Host-nimba'
const cookieValue = new RegExp(`(?:^|;\\s*)${cookieName}=([\\w-]+)`)
export const setCookie = (value: string, rest = '') => `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax${rest}`
export const readCookie = (request: IncomingMessage) => request.headers.cookie?.match(cookieValue)?.[1]

export async function readBody(request: IncomingMessage, longest: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length
    if (length > longest) throw new NimbaError('REQUEST_TOO_LARGE', 'The request is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export const readForm = async (request: IncomingMessage) => new URLSearchParams((await readBody(request, 10_000)).toString('utf8'))

/** Who sent a request, from the header the operator's proxy sets. The proxy adds its entry last, and a visitor can forge the others. */
export function visitorAddress(request: IncomingMessage, header: string | undefined): string {
  const named = header && request.headers[header.toLowerCase()]?.toString().split(',').at(-1)?.trim()
  const address = named && isIP(named) ? named : request.socket.remoteAddress ?? ''
  return address.replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*/, '')
}
