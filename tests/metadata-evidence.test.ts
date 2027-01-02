import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { indexed, snapshot } from '../src/grounding/cache.js'
import { parse } from '../src/grounding/parse.js'

it('marks dynamic field access on records without confusing map lookups or saving literal values', () => {
  const [item] = parse('classes/Survey.cls', "class Survey {\n  void inspect(SObject row, Map<String,String> data) {\n    row.get('Private__c');\n    row.put('Other__c', data.get('key'));\n  }\n}")
  expect(item?.evidence).toEqual([
    { reference: 'SObject.get', kind: 'dynamic', line: 3 },
    { reference: 'SObject.put', kind: 'dynamic', line: 4 },
  ])
})

it('ignores local types, fields and platform classes while retaining external and dynamic calls', () => {
  const [item] = parse('classes/Renderer.cls', `public class Renderer {
    private class Indicator { String label; }
    private enum Level { LOW, HIGH }
    private interface Rule {}
    static final Map<String, Indicator> FIELD_MAPPINGS = new Map<String, Indicator>();
    static final List<String> DISPLAY_LABELS = new List<String>();
    static void run(Rule rule, Level level) {
      Indicator current = new Indicator();
      current.refresh();
      FIELD_MAPPINGS.get('key');
      DISPLAY_LABELS.add('label');
      Matcher matcher = Pattern.compile('x').matcher('abc');
      Schema.SObjectType token = Account.SObjectType;
      Schema.DescribeFieldResult result = Schema.SObjectType.Account.fields.Amount__c.getDescribe();
      BookingService.assign();
      Database.query(query);
      Flow.Interview.createInterview(name, params);
      new Flow.Interview.NextStep(params).start();
    }
  }`)
  expect(item?.references).toEqual(['Account', 'Account.Amount__c', 'BookingService', 'NextStep'])
  expect(item?.evidence?.filter(e => e.kind === 'dynamic')).toEqual([
    { kind: 'dynamic', reference: 'Database.query', line: 16 },
    { kind: 'dynamic', reference: 'Flow.Interview.createInterview', line: 17 },
  ])
  expect(item?.evidence).toContainEqual({ kind: 'calls', reference: 'NextStep', line: 18, targetType: 'Flow' })
})

it('resolves fields and DML through ordinary declarations and parameters regardless of variable case', () => {
  const [item] = parse('classes/Allocator.cls', `class Allocator {
    void move(Shift__c Source) {
      Shift__c Target;
      target.Role__c = source.Role__c;
      update TARGET;
    }
  }`)
  expect(item?.references).toEqual(['Shift__c', 'Shift__c.Role__c'])
  expect(item?.evidence).toEqual(expect.arrayContaining([
    { reference: 'Shift__c.Role__c', kind: 'writes', line: 4, targetType: 'CustomField' },
    { reference: 'Shift__c.Role__c', kind: 'reads', line: 4, targetType: 'CustomField' },
    { reference: 'Shift__c', kind: 'writes', line: 5, targetType: 'CustomObject', role: 'dml-update' },
  ]))
})

it('keeps only typed evidence and safe dynamic markers in the restored snapshot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nimba-evidence-'))
  try {
    for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
    vi.stubEnv('NIMBA_POLICY', undefined)
    const root = join(home, 'project')
    await mkdir(root)
    const files = new Map([['classes/Save.cls', [
      'Shift__c row = new Shift__c(',
      '  Role__c = value);',
      'Database.insert(row);',
      "Database.queryWithBinds('Private__c', bindings, mode);",
      "Flow.Interview.createInterview('HiddenFlow', options);",
    ].join('\n')]])
    const members = await indexed(root, files)
    expect(members[0]?.evidence).toEqual(expect.arrayContaining([
      { reference: 'Shift__c.Role__c', kind: 'writes', line: 2, targetType: 'CustomField' },
      { reference: 'Shift__c', kind: 'writes', line: 3, targetType: 'CustomObject' },
      { reference: 'Database.queryWithBinds', kind: 'dynamic', line: 4 },
      { reference: 'Flow.Interview.createInterview', kind: 'dynamic', line: 5 },
    ]))
    const raw = await readFile((await snapshot(await realpath(root)))!, 'utf8')
    expect(raw).not.toMatch(/Private__c|HiddenFlow|bindings/)
    expect(raw).toContain('Database.queryWithBinds')
    vi.resetModules()
    const restarted = await import('../src/grounding/cache.js')
    expect(await restarted.indexed(root, files)).toEqual(members)
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

it('keeps Apex line numbers through comments, literals, multiline SOQL and DML', () => {
  const [item] = parse('classes/Booking.cls', [
    'public class Booking {',
    '  /* Wrong.run();',
    '     Database.query(secret); */',
    "  String value = 'DoNotIndex__c';",
    '  Shift__c row = [SELECT',
    '    Slots__c,',
    '    Filled__c FROM Shift__c WHERE Active__c = true];',
    '  row.Filled__c = row.Slots__c;',
    '  update row;',
    '  ShiftService.save(row);',
    '  System.debug(row);',
    "  Database.query('SELECT Private__c FROM Customer__c');",
    "  Type.forName('hidden');",
    '}',
  ].join('\r\n'))
  expect(item?.evidence).toEqual(expect.arrayContaining([
    { kind: 'reads', reference: 'Shift__c.Slots__c', line: 6, targetType: 'CustomField' },
    { kind: 'reads', reference: 'Shift__c.Active__c', line: 7, targetType: 'CustomField' },
    { kind: 'writes', reference: 'Shift__c.Filled__c', line: 8, targetType: 'CustomField' },
    { kind: 'reads', reference: 'Shift__c.Slots__c', line: 8, targetType: 'CustomField' },
    { kind: 'writes', reference: 'Shift__c', line: 9, targetType: 'CustomObject' },
    { kind: 'calls', reference: 'ShiftService', line: 10, targetType: 'ApexClass' },
    { kind: 'dynamic', reference: 'Database.query', line: 12 },
    { kind: 'dynamic', reference: 'Type.forName', line: 13 },
  ]))
  expect(JSON.stringify(item)).not.toMatch(/Private|Customer|hidden|Wrong|secret|String|DoNotIndex|System/)
  expect(item?.references).not.toContain('Database.query')
})

it('marks test-only calls and ignores built-in Apex services', () => {
  const [item] = parse('classes/BookingTest.cls', `@IsTest
    class BookingTest {
      @IsTest static void run() {
        Test.startTest();
        Reservations.book();
        Test.stopTest();
      }
    }`)
  expect(item?.evidence).toEqual([{ kind: 'test', reference: 'Reservations', line: 5, targetType: 'ApexClass' }])
})

it('tracks formula operands separately from containment and lookup schema', () => {
  const [item] = parse('objects/Shift__c/fields/Open__c.field-meta.xml', `<?xml version="1.0"?>
    <CustomField>
      <formula>
        Slots__c -
        Filled__c /* Closed__c */
      </formula>
      <referenceTo>Contact</referenceTo>
    </CustomField>`)
  expect(item?.evidence).toEqual(expect.arrayContaining([
    { kind: 'contains', reference: 'Shift__c', line: 2, targetType: 'CustomObject' },
    { kind: 'reads', reference: 'Shift__c.Slots__c', line: 4, targetType: 'CustomField' },
    { kind: 'reads', reference: 'Shift__c.Filled__c', line: 5, targetType: 'CustomField' },
    { kind: 'schema', reference: 'Contact', line: 7, targetType: 'CustomObject' },
  ]))
  expect(item?.references).not.toContain('Shift__c.Closed__c')
})

it('uses the Flow target for writes and the triggering record for values', () => {
  const [flow] = parse('flows/Assign.flow-meta.xml', `<Flow>
    <start><object>Shift__c</object></start>
    <recordUpdates>
      <object>Contact</object>
      <filters><field>Active__c</field></filters>
      <inputAssignments>
        <field>Position__c</field>
        <value><elementReference>$Record.Role__c</elementReference></value>
      </inputAssignments>
    </recordUpdates>
    <subflows><flowName>Notify</flowName></subflows>
    <actionCalls><actionName>Helper</actionName><actionType>apex</actionType></actionCalls>
  </Flow>`)
  expect(flow?.evidence).toEqual(expect.arrayContaining([
    { kind: 'reads', reference: 'Contact.Active__c', line: 5, targetType: 'CustomField' },
    { kind: 'writes', reference: 'Contact.Position__c', line: 7, targetType: 'CustomField' },
    { kind: 'reads', reference: 'Shift__c.Role__c', line: 8, targetType: 'CustomField' },
    { kind: 'calls', reference: 'Notify', line: 11, targetType: 'Flow' },
    { kind: 'calls', reference: 'Helper', line: 12, targetType: 'ApexClass' },
  ]))
})

it('separates grants, imports, UI dependencies and unresolved dynamic imports', () => {
  const [grant] = parse('permissionsets/Staff.permissionset-meta.xml', `<PermissionSet>
    <fieldPermissions><field>Shift__c.Role__c</field></fieldPermissions>
    <classAccesses><apexClass>Helper</apexClass></classAccesses>
  </PermissionSet>`)
  expect(grant?.evidence).toContainEqual({ kind: 'access', reference: 'Shift__c.Role__c', line: 2, targetType: 'CustomField' })
  expect(grant?.evidence).toContainEqual({ kind: 'access', reference: 'Helper', line: 3, targetType: 'ApexClass' })
  const [js] = parse('lwc/card/card.js', `// import ignored from 'c/hidden'
    import save from '@salesforce/apex/Booking.save'
    import name from '@salesforce/schema/Account.Name'
    import row from 'c/row'
    const lazy = import(path)
    const arbitrary = '@salesforce/apex/Private.value'`)
  expect(js?.evidence).toEqual(expect.arrayContaining([
    { kind: 'calls', reference: 'Booking', line: 2, targetType: 'ApexClass' },
    { kind: 'schema', reference: 'Account.Name', line: 3, targetType: 'CustomField' },
    { kind: 'ui', reference: 'row', line: 4, targetType: 'LightningComponentBundle' },
    { kind: 'dynamic', reference: 'import', line: 5 },
  ]))
  expect(JSON.stringify(js)).not.toMatch(/hidden|Private|path/)
})
