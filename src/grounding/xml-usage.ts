import type { Element } from '@xmldom/xmldom'
import type { References } from './evidence.js'

export function value(node: Element, key: string) {
  return Array.from(node.children).find(e => e.localName === key)?.textContent?.trim()
}

const reportColumns = new Map([
  ['column', 'column'], ['dateColumn', 'filter'], ['groupingColumn', 'grouping'],
  ['sortColumn', 'sort'], ['reportColumn', 'column'], ['sourceColumn', 'filter'],
])
function columnRole(key: string, parent: string) {
  if (parent === 'criteriaItems' || parent === 'dashboardFilters' || parent === 'filter') return 'filter'
  if (key === 'field' && (parent === 'groupingsDown' || parent === 'groupingsAcross')) return 'grouping'
  if (key === 'field' && parent === 'columns') return 'column'
  return reportColumns.get(key)
}

export function contextObject(root: Element, owner?: string) {
  switch (root.localName) {
    case 'QuickAction': return value(root, 'targetObject') ?? owner
    case 'Report': return /^CustomEntity\$(\w+)/.exec(value(root, 'reportType') ?? '')?.[1]
    case 'ReportType': return value(root, 'baseObject')
    default: return owner
  }
}

// Relationship paths in ReportType tables are names of joins, not the owning object's API name.
function reportField(text: string, table?: string) {
  const ref = text.replace(/^(?:\w+!|FK_\$)/, '')
  const path = /^(?:(\w+(?:\.\w+)*)[.$])?(\w+)$/.exec(ref)
  if (!path) return
  const owner = path[1] ?? table
  if (owner && /^\w+$/.test(owner) && !/__r$/i.test(owner)) return owner + '.' + path[2]
  if (/__c$/i.test(path[2]!)) return path[2]
}

type Leaf = { source: string; node: Element; object?: string }
export function usage(context: Leaf, key: string, text: string, line: number, refs: References) {
  const { source, node, object } = context
  const parent = node.localName!
  if (source === 'WebLink' || source === 'webLinks') {
    if (key === 'url') {
      const match = /^\/(?:lightning\/)?flow\/([A-Za-z_]\w*)(?:[?#]|$)/i.exec(text)
      if (match) refs.add(match[1], 'calls', line, 'Flow', 'button')
    } else if (key === 'page') refs.add(text, 'ui', line, 'ApexPage', 'button')
    return true
  }
  if (source === 'FlexiPage' && parent === 'componentInstanceProperties' && key === 'value' && value(node, 'name') === 'flowName') {
    const instance = node.parentElement
    if (instance && value(instance, 'componentName') === 'flowruntime:interview') {
      refs.add(text, 'calls', line, 'Flow', 'screen')
    }
    return true
  }
  if (source === 'Flow' && key === 'actionName' && value(node, 'actionType') === 'flow') {
    refs.add(text, 'calls', line, 'Flow', 'action')
    return true
  }
  if (source === 'ListView' || source === 'listViews') {
    if (key === 'columns' || (key === 'field' && parent === 'filters')) {
      refs.add(reportField(text, object), 'reads', line, 'CustomField', key === 'columns' ? 'column' : 'filter')
    }
    return true
  }
  if (source === 'Report' || source === 'ReportType' || source === 'Dashboard') {
    if (key === 'report') refs.add(text, 'ui', line, 'Report', 'report')
    if (key === 'baseObject') refs.add(text, 'schema', line, 'CustomObject', 'base-object')
    if (key === 'reportType') {
      const custom = /^CustomEntity\$(\w+)(?:@(\w+\.\w+))?$/.exec(text)
      if (!custom) refs.add(text, 'reads', line, 'ReportType', 'report-type')
      else {
        refs.add(custom[1], 'reads', line, 'CustomObject', 'report-type')
        refs.add(custom[2], 'reads', line, 'CustomField', 'join')
      }
    }
    const role = columnRole(key, parent)
    if (role && (key === 'field' || reportColumns.has(key))) {
      const table = source === 'ReportType' ? value(node, 'table') ?? object : object
      refs.add(reportField(text, table), 'reads', line, 'CustomField', role)
    }
    return true
  }
  return actions(context, key, text, line, refs)
}

function actions({ source, node, object }: Leaf, key: string, text: string, line: number, refs: References) {
  if (source === 'CustomTab' && key === 'page') {
    refs.add(text, 'ui', line, 'ApexPage', 'tab')
    return true
  }
  if (source === 'Workflow') {
    if (key === 'field') {
      const update = node.localName === 'fieldUpdates'
      refs.add(reportField(text, object), update ? 'writes' : 'reads', line, 'CustomField', update ? 'update' : 'criteria')
    } else if (key === 'template') refs.add(text, 'ui', line, 'EmailTemplate', 'template')
    else return false
    return true
  }
  if (source !== 'QuickAction') return false
  if (key === 'targetObject') refs.add(text, 'writes', line, 'CustomObject', 'target')
  else if (key === 'field' || key === 'targetParentField') {
    const layout = node.localName === 'quickActionLayoutItems'
    refs.add(reportField(text, object), layout ? 'ui' : 'writes', line, 'CustomField',
      layout ? 'layout' : key === 'targetParentField' ? 'parent' : 'override')
  } else if (key === 'page') refs.add(text, 'ui', line, 'ApexPage', 'action')
  else if (key === 'flowDefinition') refs.add(text, 'calls', line, 'Flow', 'action')
  else if (key === 'lightningWebComponent') refs.add(text.replace(/^c:/, ''), 'ui', line, 'LightningComponentBundle', 'action')
  else if (key === 'lightningComponent') refs.add(text.replace(/^c:/, ''), 'ui', line, 'AuraDefinitionBundle', 'action')
  else return false
  return true
}
