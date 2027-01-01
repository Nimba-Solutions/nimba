import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { NimbaError } from '../errors.js'

const JsonObject = z.record(z.string(), z.json())
/** What a Salesforce scratch org definition file says, such as its edition, features and settings. */
export type ScratchShape = z.infer<typeof JsonObject>

export function readShape(file: string): ScratchShape {
  try {
    return JsonObject.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    throw new NimbaError('SCRATCH_DEFINITION', `Cannot read ${file} as a JSON object.`, { cause: error })
  }
}
