import { expect, it } from 'vitest'
import { prerequisites } from '../src/grounding/destination.js'
import type { Graph } from '../src/grounding/report.js'
import { metadataOrg } from './metadata.js'

it('distinguishes hidden fields from fields absent from both destination APIs', async () => {
  const server = await metadataOrg({
    reply: r => r.path.includes('/describe') ? { fields: [{ name: 'Name' }] } : { sobjects: [{ name: 'Account' }] },
    listed: () => '<result><fullName>Account.Secret__c</fullName><type>CustomField</type></result>',
  })
  try {
    const graph: Graph = { nodes: [], edges: ['Name', 'Secret__c', 'Missing__c'].map(name => ({
      reference: 'Account.' + name, targetType: 'CustomField', kind: 'reads', resolution: 'unresolved',
      from: 'caller', path: 'Caller.cls', line: 3,
    })) }
    const rows = await prerequisites(server.org, graph, { move: ['caller'] })
    expect(rows).toMatchObject([
      { state: 'present', action: '' },
      { state: 'present', action: expect.stringContaining('permissions') },
      { state: 'not-visible' },
    ])
  } finally { await server.close() }
})
