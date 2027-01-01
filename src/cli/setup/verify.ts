import { staticPlan } from '../../daemon/access.js'
import { loadRawYaml } from '@db-lyon/flowkit'
import { join } from 'node:path'
import { z } from 'zod'

export async function verifyProject(root: string) {
  try {
    const project = z.object({ flows: z.record(z.string(), z.unknown()).optional() }).parse(loadRawYaml(join(root, 'nimba.yml')))
    const flow = Object.keys(project.flows ?? {}).find(key => /^[\w-]{1,100}$/.test(key)) ?? 'dev_org'
    const steps = staticPlan(root, flow)
    return { ok: true, flow, steps: steps.length } as const
  } catch {
    return { ok: false, message: 'Could not inspect a static flow. Review nimba.yml and run nimba flow list in a trusted checkout.' } as const
  }
}
