import { AsyncLocalStorage } from 'node:async_hooks'
import { pathToFileURL } from 'node:url'
import { sep } from 'node:path'
import { createRequire, registerHooks } from 'node:module'

const scope = new AsyncLocalStorage<{ prefix: string; id: string }>()
export function withTaskFiles<T>(root: string, id: string, work: () => Promise<T>) {
  return scope.run({ prefix: pathToFileURL(root + sep).href, id }, work)
}

const packageName = String(createRequire(import.meta.url)('../package.json').name)
let ready = false

/** Let a project's own task files import Nimba and flowkit without installing them. They get the copies that are running. */
export function provideNimba(): void {
  if (ready) return
  ready = true
  registerHooks({
    resolve(name, context, next) {
      if (name === 'nimba' || name === '@nimba/cli') return next(packageName, { ...context, parentURL: import.meta.url })
      const resolved = next(name, name === '@db-lyon/flowkit' ? { ...context, parentURL: import.meta.url } : context)
      const run = scope.getStore()
      if (!run || !resolved.url.startsWith(run.prefix) || resolved.url.includes('/node_modules/')) return resolved
      const url = new URL(resolved.url)
      url.searchParams.set('nimbaRun', run.id)
      return { ...resolved, url: url.href }
    },
  })
}
