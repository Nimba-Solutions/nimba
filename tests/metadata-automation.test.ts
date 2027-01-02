import { expect, it } from 'vitest'
import { parse } from '../src/grounding/parse.js'
import { relationships } from '../src/grounding/relationships.js'

it('resolves formula relationships through local lookup definitions and preserves the source line', () => {
  const path = 'objects/Shift__c/fields/Site__c.field-meta.xml'
  const [lookup] = parse(path, '<CustomField><referenceTo>Building__c</referenceTo></CustomField>')
  const [formula] = parse('objects/Shift__c/fields/Full__c.field-meta.xml', `<CustomField>
    <formula>IF(ISBLANK(Name), "Ignore__c",
      Site__r.Name &amp; TEXT(CreatedDate)) /* Skip__c */
    </formula>
  </CustomField>`)
  const resolve = relationships([{ ...lookup!, path }])
  expect(formula?.references).toEqual(['Shift__c', 'Shift__c.CreatedDate', 'Shift__c.Name', 'Shift__c.Site__r.Name'])
  expect(formula?.evidence?.flatMap(resolve)).toEqual(expect.arrayContaining([
    expect.objectContaining({ reference: 'Shift__c.Site__c', role: 'lookup', line: 3 }),
    expect.objectContaining({ reference: 'Building__c.Name', relationshipPath: 'Shift__c.Site__r.Name', line: 3 }),
  ]))
})

it('distinguishes global variables from record fields and never saves label values', () => {
  const [rule] = parse('objects/Case/validationRules/Authorized.validationRule-meta.xml', `<ValidationRule>
    <errorConditionFormula>AND(NOT($Permission.Reopen), ISCHANGED(Status),
      NOT(ISBLANK($User.Department)), $Setup.Rules__c.Active__c,
      TEXT(PRIORVALUE(Status)) = $Label.Closed, $CustomMetadata.Policy__mdt.Default.Active__c,
      ISPICKVAL(Priority, 'Private__c'), TRUE)</errorConditionFormula>
    <errorMessage>Private</errorMessage>
  </ValidationRule>`)
  expect(rule?.references).toEqual(['Case', 'Case.Priority', 'Case.Status', 'Closed', 'Policy__mdt',
    'Policy__mdt.Active__c', 'Reopen', 'Rules__c', 'Rules__c.Active__c', 'User', 'User.Department'])
  expect(parse('labels/CustomLabels.labels-meta.xml',
    '<CustomLabels><labels><fullName>Closed</fullName><value>Private</value></labels></CustomLabels>'))
    .toEqual([{ type: 'CustomLabel', name: 'Closed', references: [], evidence: [] }])
})

it('distinguishes Flow record variables and loop items from resources with no known object type', () => {
  const [flow] = parse('flows/Assign.flow-meta.xml', `<Flow>
    <start><object>Contact</object><filterFormula>ISCHANGED({!$Record.Email})</filterFormula></start>
    <assignments><assignmentItems><assignToReference>Item.Status__c</assignToReference>
      <value><elementReference>$Record__Prior.LastName</elementReference></value>
    </assignmentItems></assignments>
    <formulas><expression>IF({!Flag}, {!Item.Subject}, "Secret")</expression></formulas>
    <loops><name>Item</name><collectionReference>Cases</collectionReference></loops>
    <recordLookups><name>Cases</name><object>Case</object></recordLookups>
    <recordUpdates><inputReference>Item</inputReference><inputAssignments><field>OwnerId</field></inputAssignments></recordUpdates>
    <textTemplates><text>Hello {!$Record.FirstName} {!Unknown.Private__c}</text></textTemplates>
    <actionCalls><actionName>Case.Send</actionName><actionType>emailAlert</actionType></actionCalls>
    <decisions><rules><conditions><leftValueReference>Request.Number__c</leftValueReference></conditions></rules></decisions>
    <variables><name>Request</name><objectType>Ticket__c</objectType></variables>
  </Flow>`)
  expect(flow?.references).toEqual(['Case', 'Case.OwnerId', 'Case.Status__c', 'Case.Subject', 'Contact', 'Contact.Email',
    'Contact.FirstName', 'Contact.LastName', 'Ticket__c', 'Ticket__c.Number__c'])
  expect(flow?.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'writes', reference: 'Case.Status__c', line: 3 }),
    expect.objectContaining({ kind: 'reads', reference: 'Contact.LastName', line: 4 }),
    expect.objectContaining({ kind: 'reads', reference: 'Case.Subject', line: 6 }),
    expect.objectContaining({ kind: 'calls', reference: 'Case', targetType: 'Workflow', line: 11 }),
  ]))
})

it('links email references across template formats while excluding subject and body text', () => {
  const [message] = parse('email/Support/Reply.email', `<messaging:emailTemplate recipientType="Contact" relatedToType="Case">
    <messaging:htmlEmailBody>
    {!recipient.FirstName} {!relatedTo.Account.Name} {!IF(TRUE, 'Hidden.Text', Case.Subject)}
    {{{Account.Code__c}}} <c:Signature/> <!-- {!Hidden.Field} -->
    </messaging:htmlEmailBody>
  </messaging:emailTemplate>`)
  expect(message?.name).toBe('Support/Reply')
  expect(message?.references).toEqual(['Account', 'Account.Code__c', 'Case', 'Case.Account.Name',
    'Case.Subject', 'Contact', 'Contact.FirstName', 'Signature'])
  const [header] = parse('email/Support/Reply.email-meta.xml',
    '<EmailTemplate><subject>Private {!Case.CaseNumber}</subject><textOnly>Hidden</textOnly></EmailTemplate>')
  expect(header?.references).toEqual(['Case', 'Case.CaseNumber'])
  expect(JSON.stringify([message, header])).not.toMatch(/Private|Hidden/)
})

it('separates sharing audiences, queue assignments, filters and workflow email templates from user data', () => {
  const [sharing] = parse('sharingRules/Account.sharingRules-meta.xml', `<SharingRules>
    <sharingCriteriaRules><criteriaItems><field>Industry</field><value>Private</value></criteriaItems>
      <sharedTo><group>Managers</group><roleAndSubordinates>Support</roleAndSubordinates></sharedTo>
    </sharingCriteriaRules></SharingRules>`)
  expect(sharing?.references).toEqual(['Account', 'Account.Industry', 'Managers', 'Support'])
  const [assignment] = parse('assignmentRules/Case.assignmentRules-meta.xml', `<AssignmentRules>
    <ruleEntry><assignedTo>Private</assignedTo><assignedToType>User</assignedToType></ruleEntry>
    <ruleEntry><assignedTo>Support</assignedTo><assignedToType>Queue</assignedToType>
      <formula>ISCHANGED(Status)</formula><template>Support/Reply</template></ruleEntry>
  </AssignmentRules>`)
  expect(assignment?.references).toEqual(['Case', 'Case.Status', 'Support', 'Support/Reply'])
  const [restriction] = parse('restrictionRules/Basic.rule-meta.xml', `<RestrictionRule>
    <targetEntity>Account</targetEntity><recordFilter>OwnerId = 'Private'</recordFilter>
    <userCriteria>Department = 'Other'</userCriteria></RestrictionRule>`)
  expect(restriction?.references).toEqual(['Account', 'Account.OwnerId', 'User', 'User.Department'])
})
