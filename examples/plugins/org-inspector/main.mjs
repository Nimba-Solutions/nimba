export function activate(api) {
  api.actions.register({
    name: 'org_summary',
    effect: 'read',
    async run(org) {
      return { kind: org.identity.kind, namespace: org.namespace }
    },
  })
}
