import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import type { XmlNode } from '../metadata/xml.js'
import { apiNames, EditMetadata, nameList, editOptions } from './edit-metadata.js'

const Text = z.object({ api_names: nameList, tag: z.string(), value: z.union([z.string(), z.number(), z.boolean()]).transform(String) })
type Text = z.infer<typeof Text>

export class UpdateMetadataFirstChildText extends EditMetadata<Text> {
  static override description = 'Set the text of the first element with a tag in the metadata of components, or add the element.'
  static override optionsSchema: OptionSpecs = {
    metadata_type: { type: 'string', required: true, description: 'The metadata type of the components, such as CustomObject.' },
    ...apiNames,
    tag: { type: 'string', required: true, description: 'The element to change. It is directly inside the component.' },
    value: { type: ['string', 'number', 'boolean'], required: true, description: 'The text to set.' },
    ...editOptions,
  }
  protected get type() { return (this.options as { metadata_type: string }).metadata_type }
  protected readonly schema = Text
  protected names({ api_names }: Text) { return api_names }

  protected change(component: XmlNode, _name: string, { tag, value }: Text) {
    const existing = component[tag]
    component[tag] = Array.isArray(existing) ? [value, ...existing.slice(1)] : value
  }
}
