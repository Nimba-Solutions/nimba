import { NimbaError } from '../errors.js'

/** A lookup from one object to another. A record cannot be created without a required one. */
export type Reference = { object: string; target: string; field: string; required: boolean }

/**
 * Put objects after the objects they refer to. In a cycle, an object whose lookups can all be filled in later goes first.
 * When there is none, `guess` picks the first object, and otherwise the user has to choose.
 */
export function loadOrder(objects: readonly string[], references: readonly Reference[], guess: boolean): string[] {
  const order: string[] = []
  let left = [...objects].sort()
  while (left.length) {
    const waiting = references.filter(({ object, target }) => left.includes(object) && left.includes(target))
    const ready = left.filter(object => !waiting.some(reference => reference.object === object))
    const first = left.find(object => !waiting.some(reference => reference.object === object && reference.required)) ?? (guess ? left[0] : undefined)
    const next = ready.length ? ready : first === undefined ? [] : [first]
    if (!next.length) {
      throw new NimbaError('OBJECT_CYCLE', 'These objects need each other, so none can load first. Leave out one of the lookups with ignore, or set break_cycles to auto.\n'
        + waiting.filter(({ required }) => required).map(({ object, field, target }) => `${object}.${field} refers to ${target}`).join('\n'))
    }
    order.push(...next)
    left = left.filter(object => !next.includes(object))
  }
  return order
}
