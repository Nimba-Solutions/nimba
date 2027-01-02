import { rankHybrid } from '@db-lyon/flowkit'
import type { MetadataItem } from './query.js'

const filler = new Set('a an and are can could do does for from how i in inside is it many much of on or our the their this to we what when where which who why with would'.split(' '))

function words(name: string) {
  return name.replace(/__(?:c|mdt|e|x|b|r)\b/gi, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_./-]+/g, ' ').trim()
}

export function descriptions(source: MetadataItem[]) {
  const objects = new Map(source.filter(item => item.type === 'CustomObject' && item.label)
    .map(item => [item.package + '/' + item.name, item.label]))
  return (item: MetadataItem) => {
    const [parent, field] = item.name.split('.')
    const object = field && parent ? objects.get(item.package + '/' + parent) ?? words(parent) : ''
    const name = words(field ?? item.name)
    const owner = item.package && item.package !== 'force-app' && item.package !== '.' ? words(item.package) : ''
    return [...new Set([item.label || name, item.help ?? '', item.description ?? '', object,
      owner, item.dataType || words(item.type)].filter(Boolean))]
  }
}

export function rank(hits: { item: MetadataItem; score: number }[], query: string,
  describe: (item: MetadataItem) => string[], limit: number) {
  const terms = query.split(/\s+/).filter(word => !filler.has(word.toLowerCase())).join(' ')
  return rankHybrid(hits, terms || query, item =>
    [item.name, item.label ?? '', item.package ?? '', ...describe(item)], limit)
    .map(({ item, score, rankScore }) => ({ ...item, similarity: score, rankScore }))
}
