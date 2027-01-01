import { setTimeout as pause } from 'node:timers/promises'

/** Seconds to wait before each new attempt. */
const waits = [1, 2, 4, 8, 15]

/** Make an attempt, and make it again after a wait while `mayPass` accepts its error. */
export async function repeat<T>(attempt: () => Promise<T>, mayPass: (error: unknown) => boolean): Promise<T> {
  for (const seconds of waits) {
    try {
      return await attempt()
    } catch (error) {
      if (!mayPass(error)) throw error
      await pause(seconds * 1000)
    }
  }
  return attempt()
}

/** Whether the network failed. fetch throws only these when it does: the first before an answer, the second in the middle of one. */
export const isLostConnection = (error: unknown): error is TypeError =>
  error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated')

const noConnection = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']

/** Whether there was never a connection. Then nothing was sent, so even a change is safe to send again. */
export const wasNeverSent = (error: unknown) => isLostConnection(error)
  && error.cause instanceof Error && 'code' in error.cause && noConnection.includes(String(error.cause.code))

class Busy extends Error {
  constructor(readonly response: Response) { super(`HTTP ${response.status}`) }
}

/** fetch, with the whole answer read. It repeats a GET that the network or a busy server failed, and a change only if it was never sent. */
export async function steadyFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const reads = (init.method ?? 'GET') === 'GET'
  let refusals = 0
  // GitHub sometimes refuses a new token for a moment. A wrong token should not take long to report.
  const isBusy = ({ status }: Response) => [502, 503, 504].includes(status) || status === 401 && ++refusals < 3
  try {
    return await repeat(async () => {
      const answer = await fetch(url, init)
      const response = answer.body ? new Response(await answer.arrayBuffer(), answer) : answer
      if (reads && isBusy(response)) throw new Busy(response)
      return response
    }, error => error instanceof Busy || (reads ? isLostConnection(error) : wasNeverSent(error)))
  } catch (error) {
    if (error instanceof Busy) return error.response
    throw error
  }
}
