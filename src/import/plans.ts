import { PlanSchema, UiOptionsSchema } from '../publisher/steps.js'
import { isValues, type CciPlan, type Values } from './cumulusci.js'

const settings = ['slug', 'tier', 'is_listed', 'allowed_org_providers'] as const
const messages = ['preflight_message', 'post_install_message', 'error_message'] as const
/** `lost` names the keys that Nimba does not have, or whose value it does not take. */
type Converted = { values: Values; lost: string[] }

/** What a plan says besides its steps and checks. A plan's `..._additional` message follows the one it adds to. */
export function planSettings(plan: CciPlan): Converted {
  const values: Values = { title: plan.title }
  const lost = Object.keys(plan).filter(key => !['title', 'description', 'steps', 'checks', ...settings, ...messages.flatMap(name => [name, `${name}_additional`])].includes(key))
  for (const name of settings) {
    if (plan[name] === undefined) continue
    if (PlanSchema.shape[name].safeParse(plan[name]).success) values[name] = plan[name]
    else lost.push(name)
  }
  for (const name of messages) {
    const parts = [plan[name], plan[`${name}_additional`]].filter(isText)
    if (parts.length) values[name] = parts.join('\n\n')
  }
  return { values, lost }
}

/** CumulusCI requires a step unless it says otherwise, and then recommends it unless it says otherwise. */
export function uiOptions(options: Values): Converted {
  const { is_required, is_recommended = true, ...rest } = options
  const values: Values = {}
  const lost: string[] = []
  for (const [key, value] of Object.entries(rest)) {
    if (isValues(value)) {
      // The steps that the task becomes, by name.
      const inner = uiOptions(value)
      if (Object.keys(inner.values).length) values[key] = inner.values
      lost.push(...inner.lost.map(name => `${key}.${name}`))
    } else if ((key === 'name' || key === 'description' || key === 'kind') && UiOptionsSchema.shape[key].safeParse(value).success) values[key] = value
    else if (value !== null && value !== '') lost.push(key)
  }
  if (is_required !== undefined) values.status = is_required ? 'required' : is_recommended ? 'recommended' : 'optional'
  return { values, lost }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
