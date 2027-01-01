import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { steadyFetch } from '../src/network.js'

const server = createServer((request, response) => answer(request, response))
let answer: RequestListener
let requests: string[] = []
const listen = (port = 0) => new Promise<string>(ready => server.listen(port, '127.0.0.1', () => ready(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))
const stop = () => new Promise(done => { server.closeAllConnections(); server.close(done) })
/** Give each answer in turn: a status, or `cut` to drop the connection in the middle of the body. */
const answers = (...given: (number | 'cut')[]) => {
  requests = []
  answer = (request, response) => {
    requests.push(request.method!)
    const next = given.shift()!
    if (next !== 'cut') return void response.writeHead(next).end('text')
    response.writeHead(200, { 'content-length': 100 }).write('te')
    setTimeout(() => response.destroy(), 50)
  }
}
afterEach(stop)

it('repeats a read that a busy server or the network failed', async () => {
  answers(503, 'cut', 200)
  expect(await (await steadyFetch(await listen())).text()).toBe('text')
  expect(requests).toHaveLength(3)
})

it('reports a refused token after three tries', async () => {
  answers(401, 401, 401)
  expect((await steadyFetch(await listen())).status).toBe(401)
})

it('never repeats a change that may have arrived', async () => {
  answers(503, 'cut')
  const url = await listen()
  expect((await steadyFetch(url, { method: 'POST' })).status).toBe(503)
  await expect(steadyFetch(url, { method: 'POST' })).rejects.toThrow('terminated')
  expect(requests).toHaveLength(2)
})

it('sends a change again when there was no connection to send it over', async () => {
  answers(200)
  const url = await listen()
  await stop()
  const sent = steadyFetch(url, { method: 'POST' })
  await new Promise(done => setTimeout(done, 300))
  await listen(Number(new URL(url).port))
  expect((await sent).status).toBe(200)
  expect(requests).toEqual(['POST'])
})
