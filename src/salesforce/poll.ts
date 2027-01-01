import { setTimeout as pause } from 'node:timers/promises'

/** Call `check` until it returns something. Between calls it waits `interval` seconds, or else a little longer each time, up to 10 seconds. */
export async function poll<T>(check: () => Promise<T | undefined>, signal?: AbortSignal, interval?: number): Promise<T> {
  for (let seconds = 1; ; seconds = Math.min(seconds + 1, 10)) {
    const found = await check()
    if (found !== undefined) return found
    await pause((interval ?? seconds) * 1000, undefined, { signal })
  }
}
