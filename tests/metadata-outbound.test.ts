import { expect, it } from 'vitest'
import { parse, supported } from '../src/grounding/parse.js'

it('retains only literal named credential aliases and the line calling setEndpoint', () => {
  const [component] = parse('classes/Notify.cls', `public class Notify {
    private System.HttpRequest request;
    void send(String fragment) {
      HttpRequest local = new HttpRequest();
      local.setEndpoint('callout:Desk_API/orders?key=privateValue');
      this.request.setEndpoint('callout:Pack__Notify');
      local.setEndpoint('callout:Upload/' + fragment);
      local.setEndpoint('callout:Partial' + fragment);
      local.setEndpoint(fragment);
      local.setEndpoint('https://private.example/api?q=privateValue');
      local.setEndpoint('callout:ghp_hidden');
      local.setHeader('Authorization','Bearer secretValue');
      // local.setEndpoint('callout:Ignored');
      String note = 'callout:Ignored';
    }
  }`)
  expect(component!.evidence?.filter(e => e.targetType === 'NamedCredential')).toEqual([
    ...['Desk_API', 'Pack__Notify', 'Upload'].map((reference, index) => ({
      reference, kind: 'calls', targetType: 'NamedCredential', role: 'callout', line: index + 5,
    })),
    ...[8, 9, 10, 11].map(line => ({
      reference: 'HttpRequest.setEndpoint', kind: 'dynamic', targetType: 'NamedCredential', role: 'callout', line,
    })),
  ])
  expect(JSON.stringify(component)).not.toMatch(/private|orders|Ignored|Partial|hidden|secretValue|fragment|https/i)
})

it('does not infer a callout from an unrelated method or index credential definitions', () => {
  const [result] = parse('classes/Other.cls', `class Other {
    void run(Router router) { router.setEndpoint('callout:FalseMatch'); }
  }`)
  expect(result!.references).toEqual(['Router'])
  expect(supported('namedCredentials/Desk_API.namedCredential-meta.xml')).toBe(false)
  expect(supported('externalCredentials/Desk_API.externalCredential-meta.xml')).toBe(false)
})

it('recognizes outbound Flow actions without retaining parameters or creating spurious objects', () => {
  const [result] = parse('flows/Send.flow-meta.xml', `<Flow>
    <actionCalls><actionType>externalService</actionType>
      <actionName>Shipping.dispatch</actionName>
      <inputParameters><name>authorization</name><value><stringValue>Bearer privateValue</stringValue></value></inputParameters>
    </actionCalls>
    <actionCalls><actionName>Shift__c.SendNotice</actionName><actionType>outboundMessage</actionType></actionCalls>
    <actionCalls><actionName>{!privateVariable}</actionName><actionType>outboundMessage</actionType></actionCalls>
    <actionCalls><actionName>https://private.example</actionName><actionType>externalService</actionType></actionCalls>
  </Flow>`)
  expect(result!.references).toEqual(['Shift__c.SendNotice', 'Shipping.dispatch'])
  expect(result!.evidence).toMatchObject([
    { reference: 'Shipping.dispatch', targetType: 'ExternalServiceRegistration', role: 'external-service', line: 3 },
    { reference: 'Shift__c.SendNotice', targetType: 'WorkflowOutboundMessage', role: 'outbound-message', line: 6 },
    { reference: 'Flow.outboundMessage', kind: 'dynamic', line: 7 },
    { reference: 'Flow.externalService', kind: 'dynamic', line: 8 },
  ])
  expect(JSON.stringify(result)).not.toMatch(/private|Bearer|authorization|https/i)
})
