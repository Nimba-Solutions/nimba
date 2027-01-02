import { expect, it } from 'vitest'
import { parse } from '../src/grounding/parse.js'

function apex(source: string, file = 'classes/Example.cls') {
  const [item] = parse(file, source)
  expect(item?.incomplete).toBeUndefined()
  return item!.evidence!
}

it('resolves query aliases, standard fields and semi-joins without treating child relationships as objects', () => {
  const evidence = apex(`public class Example {
    void load(Shift__c criteria) {
      List<Account> data = [
        SELECT Id, a.Name, Customer__r.Owner.Name,
          (SELECT Id, Email FROM Contacts WHERE Active__c = true ORDER BY CreatedDate)
        FROM Account a
        WHERE Status__c = :criteria.State__c
        AND Id IN (SELECT AccountId FROM Opportunity WHERE IsClosed = false)
        ORDER BY Industry
      ];
    }
  }`)
  expect(evidence).toEqual(expect.arrayContaining([
    { kind: 'reads', reference: 'Account.Name', targetType: 'CustomField', line: 4 },
    { kind: 'reads', reference: 'Account.Customer__r.Owner.Name', targetType: 'Relationship', role: 'relationship', line: 4 },
    { kind: 'reads', reference: 'Account.Contacts.Email', targetType: 'Relationship', role: 'child-query', line: 5 },
    { kind: 'reads', reference: 'Account.Contacts.Active__c', targetType: 'Relationship', role: 'child-query', line: 5 },
    { kind: 'reads', reference: 'Shift__c.State__c', targetType: 'CustomField', line: 7 },
    { kind: 'reads', reference: 'Opportunity.AccountId', targetType: 'CustomField', line: 8 },
    { kind: 'reads', reference: 'Opportunity.IsClosed', targetType: 'CustomField', line: 8 },
    { kind: 'reads', reference: 'Account.Industry', targetType: 'CustomField', line: 9 },
  ]))
  expect(evidence.some(e => /^(?:Contacts|a|criteria|Customer__r)\b/.test(e.reference))).toBe(false)
})

it('retains the complete path through nested child relationships', () => {
  const evidence = apex(`class Example {
    List<Account> rows = [SELECT Id, (SELECT Id, (SELECT Status FROM Cases) FROM Contacts) FROM Account];
  }`)
  expect(evidence).toContainEqual({ kind: 'reads', line: 2, reference: 'Account.Contacts.Cases.Status',
    targetType: 'Relationship', role: 'child-query' })
  expect(evidence.some(e => e.reference === 'Contacts' || e.reference === 'Cases')).toBe(false)
})

it('keeps class, parameter, loop and sibling method scopes separate', () => {
  const evidence = apex(`class Example {
    Account row;
    void read(Contact row, List<Shift__c> shifts) {
      row.Description = shifts[0].Role__c;
      this.row.Industry = row.Department;
      for (Booking__c current : [SELECT Id FROM Booking__c]) {
        current.Name = row.Name;
      }
    }
    void other() {
      row.Name = 'private';
      Contract current;
      current.Description = row.Name;
    }
  }`)
  const fields = evidence.filter(e => e.targetType === 'CustomField').map(e => e.reference)
  expect(fields).toContain('Contact.Description')
  expect(fields).toContain('Shift__c.Role__c')
  expect(fields).toContain('Booking__c.Name')
  expect(fields).toContain('Account.Name')
  expect(fields).toContain('Contract.Description')
  expect(fields).toContain('Account.Industry')
  expect(fields).toContain('Contact.Department')
  expect(fields).not.toContain('Contact.Industry')
  expect(fields).not.toContain('Booking__c.Description')
  expect(fields).not.toContain('Account.Description')
})

it('handles triggers and resolves literal query locators without recording dynamic arguments', () => {
  const evidence = apex(`trigger Example on Contact (before update) {
    for (Contact row : Trigger.new) {
      row.Email = Trigger.old[0].Email;
      row.put('Private__c', value);
    }
    Database.getQueryLocator([SELECT Name FROM Account]);
    Database.query('SELECT Sensitive__c FROM Private__c');
    Flow.Interview.createInterview('HiddenFlow', params);
  }`, 'triggers/Example.trigger')
  expect(evidence).toContainEqual({ kind: 'writes', reference: 'Contact.Email', line: 3, targetType: 'CustomField' })
  expect(evidence).toContainEqual({ kind: 'reads', reference: 'Contact.Email', line: 3, targetType: 'CustomField' })
  expect(evidence).toContainEqual({ kind: 'reads', reference: 'Account.Name', line: 6, targetType: 'CustomField' })
  expect(evidence.filter(e => e.kind === 'dynamic').map(e => e.reference))
    .toEqual(['SObject.put', 'Database.query', 'Flow.Interview.createInterview'])
  expect(JSON.stringify(evidence)).not.toMatch(/Private|Hidden|Sensitive|value|params/)
})

it('traces typed map values through DML and indexing without guessing user-defined values methods', () => {
  const evidence = apex(`class Example {
    void save(Map<Id, Account> changes, System.Map<Id, Shift__c> shifts, Provider custom) {
      update changes.values();
      Database.insert(shifts.values(), false);
      changes.values()[0].Name = 'new';
      update custom.values();
    }
  }`)
  expect(evidence.filter(e => e.kind === 'writes' && e.targetType === 'CustomObject')
    .map(e => [e.line, e.reference])).toEqual([[3, 'Account'], [4, 'Shift__c'], [5, 'Account']])
  expect(evidence).toContainEqual({ kind: 'writes', line: 5, reference: 'Account.Name', targetType: 'CustomField' })
})

it('preserves fragment evidence while marking a failed compilation unit incomplete', () => {
  const [fragment] = parse('classes/Fragment.cls', "Helper.run(); Database.query('private payload');")
  expect(fragment?.incomplete).toBe(true)
  expect(fragment?.references).toEqual(['Helper'])
  expect(JSON.stringify(fragment)).not.toContain('private payload')
})
