import type { Logger } from '@db-lyon/flowkit'
import type { Org } from '../salesforce/org.js'
import { quoteAll } from '../salesforce/soql.js'

/**
 * Make the newest records of some objects show up as recently viewed, so that their tabs are not empty.
 * A problem here is only a warning, because the records themselves are fine.
 */
export async function markRecentlyViewed(org: Org, objects: readonly string[], logger: Logger): Promise<void> {
  const warn = (what: string) => (error: unknown) => logger.warn(`Could not mark ${what} as recently viewed. ${error instanceof Error ? error.message : error}`)
  try {
    const { sobjects } = await org.connection.describeGlobal()
    const listed = sobjects.filter(({ name, mruEnabled }) => mruEnabled && objects.includes(name)).map(({ name }) => name)
    const custom = listed.filter(name => name.endsWith('__c'))
    // Salesforce keeps the list for a custom object only when the object has a tab.
    const tabs = custom.length ? await org.query<{ SobjectName: string }>(`SELECT SobjectName FROM TabDefinition WHERE IsCustom = true AND SobjectName IN (${quoteAll(custom)})`) : []
    const tabbed = new Set(tabs.map(({ SobjectName }) => SobjectName))
    for (const object of listed.filter(name => !custom.includes(name) || tabbed.has(name))) {
      await org.query(`SELECT Id FROM ${object} ORDER BY CreatedDate DESC LIMIT 1000 FOR VIEW`).catch(warn(`the ${object} records`))
    }
  } catch (error) {
    warn('the records')(error)
  }
}
