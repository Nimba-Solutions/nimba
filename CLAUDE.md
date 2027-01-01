# Working on Nimba

Read [docs/architecture.md](docs/architecture.md) first. `npm run check` runs the types, tests and build.

## Code

- Keep the CLI, SDK, agents, protocols, plugins and self-hosted services under MIT. Users must be able to run Publisher and the remote gateway on their own infrastructure.
- Keep implementations of Nimba-operated services such as managed relays, billing and tenant provisioning in separate private repositories. Put their clients, contracts and test doubles here. Never ship private service code in the CLI, Actions or Publisher image.

- Use flowkit for anything that is not about Salesforce. If flowkit lacks it, say so. Do not build it here.
- Define each thing once. A task's options, files and rules belong in its class.
- Send every Salesforce request through `Org`, so the guards see it.
- Call functions with types. Do not dispatch by name, cast a type to make it compile, or add a wrapper that only forwards.
- Throw `NimbaError` with a stable code when the user can act on the problem.
- Prefer functions under 40 lines and files under 200. Split by subject, not by size.
- Write a comment only for a reason the code cannot show. Do not mention past decisions, reviews or other tools' source lines.
- Add an option, setting or type only when something uses it.
- Fail when a result is incomplete. Never return part of it as if it were all.

## Tests

- Test what a user would notice. Send real HTTP to the local server in `tests/server.ts`.
- The local server shows what Nimba sends. It is no proof of what Salesforce does, so `docs/status.md` says which features have run in a real org.

## Real orgs

- Write only to a scratch org made for testing. Never change a production org or a sandbox.
- `devhub` is a production org. Use it only to create and delete scratch orgs.
- Never commit a token, an auth URL or a customer's name.
