import { validReference, type References } from './evidence.js'

// Never retain an endpoint, request path, query parameter or action input.
export function endpoint(literal: string | undefined, whole: boolean, line: number, refs: References) {
  const alias = literal?.match(/^'callout:([a-z]\w{0,254})([/?#]|'$)/i)
  if (alias?.[1] && validReference(alias[1]) && (whole || alias[2] !== "'")) {
    refs.add(alias[1], 'calls', line, 'NamedCredential', 'callout')
  } else {
    refs.add('HttpRequest.setEndpoint', 'dynamic', line, 'NamedCredential', 'callout')
  }
}

export function flowOutbound(action: string | undefined, text: string, line: number, refs: References) {
  if (action !== 'externalService' && action !== 'outboundMessage') return
  const external = action === 'externalService'
  const target = external ? 'ExternalServiceRegistration' : 'WorkflowOutboundMessage'
  const role = external ? 'external-service' : 'outbound-message'
  if (/^[a-z]\w{0,254}\.[a-z]\w{0,254}$/i.test(text) && validReference(text)) {
    refs.add(text, 'calls', line, target, role)
  } else {
    refs.add('Flow.' + action, 'dynamic', line, target, role)
  }
}
