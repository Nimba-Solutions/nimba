import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import type { XmlNode } from '../metadata/xml.js'
import { apiNames, EditMetadata, flag, nameList, editOptions } from './edit-metadata.js'

const Status = z.object({ api_names: nameList, active: flag })
type Status = z.infer<typeof Status>

export class SetDuplicateRuleStatus extends EditMetadata<Status> {
  static override description = 'Turn duplicate rules on or off.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    active: { type: 'boolean', required: true, description: 'Whether the rules are on.' },
    ...editOptions,
  }
  protected readonly type = 'DuplicateRule'
  protected readonly schema = Status
  protected names({ api_names }: Status) { return api_names }
  protected change(rule: XmlNode, _name: string, { active }: Status) { rule.isActive = String(active) }
}
