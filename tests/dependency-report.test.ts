import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { metadata } from '../src/grounding/catalog.js'

let root: string
async function file(path: string, content: string) {
  await mkdir(join(root, path, '..'), { recursive: true })
  await writeFile(join(root, path), content)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nimba-domain-'))
  vi.stubEnv('NIMBA_POLICY', '{"metadataCache":"deny"}')
  await file('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'src' }, { path: 'ops' }], sourceApiVersion: '64.0' }))
  await file('src/classes/Orders.cls', 'public class Orders {\n  void submit() {\n    Billing.charge();\n  }\n}')
  await file('src/classes/Billing.cls', 'class Billing { static void charge() { Ledger.post(); } }')
  await file('src/classes/Ledger.cls', 'class Ledger {}')
  await file('src/classes/Other.cls', 'class Other { void run() { Ledger.post(); } }')
  await file('ops/permissionsets/Support.permissionset-meta.xml',
    '<PermissionSet>\n<classAccesses><apexClass>Orders</apexClass></classAccesses>\n</PermissionSet>')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('follows matching DML events only for impact and ignores inactive triggers', async () => {
  await file('src/triggers/OnShift.trigger', 'trigger OnShift on Shift__c (after insert) { Billing.charge(); }')
  await file('src/classes/CreateTest.cls', '@isTest class CreateTest { @isTest static void run() { Shift__c row;\n insert row; } }')
  await file('src/classes/Edit.cls', 'class Edit { void save(Shift__c row) { update row; } }')
  await file('src/classes/Save.cls', 'class Save { void save(Shift__c row) { Database.upsert(row); } }')
  const request = { name: 'Billing', depth: 2 }
  const result = await metadata(root, request)
  if (result.scope !== 'static-references') throw Error()
  expect(result.items.find(item => item.name === 'CreateTest')).toMatchObject({
    via: 'OnShift', ambiguous: true, activation: { operation: 'insert', object: 'Shift__c', line: 2 },
  })
  expect(result.items.map(item => item.name)).toContain('Save')
  expect(result.items.map(item => item.name)).not.toContain('Edit')
  const plain = await metadata(root, { components: ['CreateTest'], plan: true })
  if (plain.scope !== 'dependencies') throw Error()
  expect(plain.nodes.map(node => node.name)).not.toContain('OnShift')
  await file('src/triggers/OnShift.trigger-meta.xml', '<ApexTrigger><status>Inactive</status></ApexTrigger>')
  const after = await metadata(root, request)
  if (after.scope !== 'static-references') throw Error()
  expect(after.items.map(item => item.name)).not.toContain('CreateTest')
})

it('resolves custom parent and child SOQL paths using the lookup definition', async () => {
  await file('src/objects/Client__c/Client__c.object-meta.xml', '<CustomObject/>')
  await file('src/objects/Client__c/fields/Level__c.field-meta.xml', '<CustomField/>')
  await file('src/objects/Order__c/Order__c.object-meta.xml', '<CustomObject/>')
  await file('src/objects/Order__c/fields/Buyer__c.field-meta.xml',
    '<CustomField><type>Lookup</type><referenceTo>Client__c</referenceTo><relationshipName>Sales</relationshipName></CustomField>')
  await file('src/objects/Order__c/fields/Amount__c.field-meta.xml', '<CustomField/>')
  await file('src/classes/Lookup.cls', `class Lookup {
    void run() {
      List<Order__c> orders = [SELECT Buyer__r.Level__c FROM Order__c];
      List<Client__c> clients = [SELECT Level__c, (SELECT Amount__c FROM Sales__r) FROM Client__c];
    }
  }`)
  const result = await metadata(root, { components: ['Lookup'] })
  expect(result.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ line: 3, reference: 'Client__c.Level__c', resolution: 'resolved' }),
    expect.objectContaining({ line: 4, reference: 'Order__c.Amount__c', resolution: 'resolved' }),
    expect.objectContaining({ line: 4, reference: 'Order__c.Buyer__c', role: 'lookup' }),
  ]))
  expect(result.edges.some(e => e.reference === 'Client__c.Amount__c')).toBe(false)
})

it('reports unsupported metadata suffixes without disclosing skipped file names', async () => {
  await file('src/unknown/PrivateName.customThing-meta.xml', '<CustomThing/>')
  const result = await metadata(root, { components: ['Orders'] })
  expect(result.coverage?.unsupported).toEqual({ customThing: 1 })
  expect(JSON.stringify(result)).not.toContain('PrivateName')
})

it('separates upstream and downstream traversal without adding siblings', async () => {
  const report = await metadata(root, { components: ['Billing'], depth: 2, package: 'src' })
  expect(report.nodes.map(n => n.name).sort()).toEqual(['Billing', 'Ledger', 'Orders', 'Support'])
  expect(report.edges).toContainEqual(expect.objectContaining({ kind: 'calls', path: 'src/classes/Orders.cls', line: 3 }))
  expect(report.edges).toContainEqual(expect.objectContaining({ kind: 'access', path: 'ops/permissionsets/Support.permissionset-meta.xml', line: 2 }))
  const up = await metadata(root, { components: ['Billing'], direction: 'used-by' })
  expect(up.nodes.map(n => n.name).sort()).toEqual(['Billing', 'Orders'])
  const down = await metadata(root, { components: ['Orders', 'Other'], direction: 'uses' })
  expect(down.seeds).toHaveLength(2)
  expect(down.nodes.map(n => n.name).sort()).toEqual(['Billing', 'Ledger', 'Orders', 'Other'])
})

it('previews a domain extraction without claiming shared code or access grants', async () => {
  const { plan, nodes } = await metadata(root, { components: ['Orders'], plan: true })
  const names = (ids: string[]) => nodes.filter(n => ids.includes(n.id)).map(n => n.name).sort()
  expect(names(plan!.move)).toEqual(['Billing', 'Orders'])
  expect(names(plan!.shared)).toContain('Ledger')
  expect(names(plan!.access)).toEqual(['Support'])
  expect(plan!.manifest).toContain('<members>Orders</members>')
  expect(plan!.manifest).toContain('<version>64.0</version>')
  expect(plan!.manifest).not.toContain('Ledger')
  const folder = await metadata(root, { components: ['src/classes/'], plan: true })
  expect(folder.seeds).toHaveLength(4)
})

it('rejects missing, ambiguous and partial selections and rechecks saved files', async () => {
  await file('ops/classes/Orders.cls', 'class Orders {}')
  await expect(metadata(root, { components: ['Orders'] })).rejects.toMatchObject({ code: 'METADATA_AMBIGUOUS' })
  await expect(metadata(root, { components: ['../'] })).rejects.toMatchObject({ code: 'METADATA_MISSING' })
  await expect(metadata(root, { components: ['Orders'], depth: 1, plan: true })).rejects.toMatchObject({ code: 'METADATA_SCOPE' })
  const selected = { components: ['Orders'], package: 'src', plan: true }
  const result = await metadata(root, selected)
  expect(result.edges.some(e => e.resolution === 'ambiguous' && e.candidates?.length === 2)).toBe(true)
  await file('src/classes/Orders.cls', "class Orders { void run() { Database.query('SELECT Id FROM Account'); } }")
  const updated = await metadata(root, selected)
  expect(updated.plan?.blockers.join(' ')).toContain('Database.query')
  expect(JSON.stringify(updated)).not.toContain('SELECT Id')
})
