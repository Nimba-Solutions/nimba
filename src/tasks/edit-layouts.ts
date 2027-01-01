import type { OptionSpecs } from '@db-lyon/flowkit'
import { z } from 'zod'
import { NimbaError } from '../errors.js'
import { child, insert, nodes, texts, type XmlNode } from '../metadata/xml.js'
import { listOption } from '../options.js'
import { apiNames, EditMetadata, flag, nameList, editOptions } from './edit-metadata.js'

const Position = z.strictObject({
  relative: z.enum(['before', 'after', 'top', 'bottom']).optional(),
  field: z.string().optional(), section: z.number().int().min(0).optional(), column: z.enum(['first', 'last']).default('last'),
})
const position = z.array(Position).default([])
const Items = z.object({
  api_names: nameList,
  fields: z.array(z.strictObject({ api_name: z.string(), required: flag.default(false), read_only: flag.default(false), position })
    .refine(field => !(field.required && field.read_only), 'A field cannot be both required and read_only.')).default([]),
  pages: z.array(z.strictObject({
    api_name: z.string(), height: z.number().default(200), width: z.string().default('100%'),
    show_label: flag.default(false), show_scrollbars: flag.default(false), position,
  })).default([]),
})
type Items = z.infer<typeof Items>

export class AddFieldsToPageLayout extends EditMetadata<Items> {
  static override description = 'Add fields or Visualforce pages to page layouts. Items a layout already has stay where they are.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    fields: { type: 'array', description: 'Fields to add. Each needs api_name, and may set required, read_only and position.' },
    pages: { type: 'array', description: 'Visualforce pages to add. Each needs api_name, and may set height, width, show_label, show_scrollbars and position.' },
    ...editOptions,
  }
  protected readonly type = 'Layout'
  protected readonly schema = Items
  protected names({ api_names }: Items) { return api_names }

  protected change(layout: XmlNode, name: string, { fields, pages }: Items) {
    for (const field of fields) {
      const behavior = field.required ? 'Required' : field.read_only ? 'Readonly' : 'Edit'
      add(layout, name, 'field', field, { behavior, field: field.api_name })
    }
    for (const page of pages) {
      add(layout, name, 'page', page, {
        height: String(page.height), page: page.api_name,
        showLabel: String(page.show_label), showScrollbars: String(page.show_scrollbars), width: page.width,
      })
    }
  }
}

type Place = { column: XmlNode; at: number }

function add(layout: XmlNode, name: string, tag: 'field' | 'page', item: { api_name: string; position: z.infer<typeof position> }, node: XmlNode) {
  if (columnsOf(layout).some(column => items(column).some(existing => texts(existing, tag).includes(item.api_name)))) return
  // The first position that fits the layout wins, and the top of the first section is the last resort.
  const place = [...item.position, Position.parse({ relative: 'top', section: 0 })].map(where => find(layout, where)).find(found => found)
  if (!place) throw new NimbaError('INVALID_METADATA', `The layout ${name} has no section to add ${item.api_name} to.`)
  place.column.layoutItems = items(place.column).toSpliced(place.at, 0, node)
}

function find(layout: XmlNode, { relative, field, section = 0, column: side }: z.infer<typeof Position>): Place | undefined {
  if (field === undefined) {
    const columns = nodes(nodes(layout, 'layoutSections')[section] ?? {}, 'layoutColumns')
    const column = side === 'last' ? columns.at(-1) : columns[0]
    return column && { column, at: relative === 'bottom' ? items(column).length : 0 }
  }
  for (const column of columnsOf(layout)) {
    const at = items(column).findIndex(item => texts(item, 'field').includes(field))
    if (at >= 0) return { column, at: relative === 'before' ? at : at + 1 }
  }
  return undefined
}

const items = (column: XmlNode) => nodes(column, 'layoutItems')
/** An empty column parses as text, so it is turned into an element that can take items. */
function columnsOf(layout: XmlNode): XmlNode[] {
  return nodes(layout, 'layoutSections').flatMap(section => {
    section.layoutColumns = [section.layoutColumns ?? []].flat().map(column => column === '' ? {} : column)
    return nodes(section, 'layoutColumns')
  })
}

const RelatedList = z.object({
  api_names: nameList, related_list: z.string(), fields: nameList.default([]), exclude_buttons: nameList.default([]), custom_buttons: nameList.default([]),
})
type RelatedList = z.infer<typeof RelatedList>

export class AddRelatedLists extends EditMetadata<RelatedList> {
  static override description = 'Add a related list to page layouts. A layout that has the list stays as it is.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    related_list: { type: 'string', required: true, description: 'The related list to add, such as Child__c.Parent__c.' },
    fields: listOption('The fields to show in the list.'),
    exclude_buttons: listOption('The standard buttons to leave out of the list.'),
    custom_buttons: listOption('The custom buttons to add to the list.'),
    ...editOptions,
  }
  protected readonly type = 'Layout'
  protected readonly schema = RelatedList
  protected names({ api_names }: RelatedList) { return api_names }

  protected change(layout: XmlNode, _name: string, { related_list: relatedList, fields, exclude_buttons: excludeButtons, custom_buttons: customButtons }: RelatedList) {
    if (!child(layout, 'relatedLists', 'relatedList', relatedList)) insert(layout, 'relatedLists', { customButtons, excludeButtons, fields, relatedList })
  }
}

const Action = z.object({ api_names: nameList, action_type: z.string(), action_name: z.string(), place_first: flag.default(false) })
type Action = z.infer<typeof Action>

export class AddRecordPlatformActionListItem extends EditMetadata<Action> {
  static override description = 'Add a button or a quick action to the record actions of page layouts. A layout that has the action stays as it is.'
  static override optionsSchema: OptionSpecs = {
    ...apiNames,
    action_type: { type: 'string', required: true, description: 'The type of the action, such as QuickAction or CustomButton.' },
    action_name: { type: 'string', required: true, description: 'The API name of the action.' },
    place_first: { type: 'boolean', default: false, description: 'Put the action before the others.' },
    ...editOptions,
  }
  protected readonly type = 'Layout'
  protected readonly schema = Action
  protected names({ api_names }: Action) { return api_names }

  protected change(layout: XmlNode, _name: string, { action_type: actionType, action_name: actionName, place_first: first }: Action) {
    if (!child(layout, 'platformActionList', 'actionListContext', 'Record')) insert(layout, 'platformActionList', { actionListContext: 'Record' })
    const list = child(layout, 'platformActionList', 'actionListContext', 'Record')!
    if (child(list, 'platformActionListItems', 'actionName', actionName)) return
    insert(list, 'platformActionListItems', { actionName, actionType }, first ? nodes(list, 'platformActionListItems')[0] : undefined)
    for (const [index, item] of nodes(list, 'platformActionListItems').entries()) item.sortOrder = String(index)
  }
}
