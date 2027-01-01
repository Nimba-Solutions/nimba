# Run a task or flow on another machine

Use a remote gateway when CI needs to run Salesforce validation against an approved checkout. The host keeps the source, Salesforce login and diagnostics. The client chooses a task or flow and a target from the host’s allowlist. It receives the run ID, state, timestamps and progress events.

## Prepare the host

Install the same Nimba version on both machines. Give the host a dedicated checkout of the reviewed commit and access to an existing scratch org. Verify the alias with `nimba org info dev` if you named it in Nimba.

Nimba checks the commit and working tree at startup, on submission and again before execution. Ignored files, untracked files, tracked symlinks, submodules and hidden index changes prevent a start. Keep build products, credentials and local overrides outside the checkout. Make the checkout read-only during execution to prevent changes after the final check.

The gateway requires TLS 1.3 or later with mutual authentication. Give the host and client separate certificates and private keys. The host certificate must cover the hostname in the client URL. Create a private folder for each profile under `~/.nimba/remote`, outside any Git checkout.

| File in each profile | Contents |
| --- | --- |
| `ca.pem` | CA certificates for verifying the other side |
| `cert.pem` | This machine’s certificate chain |
| `key.pem` | Its private key |
| `profile.json` | Host or client settings |

On Unix, use mode `700` for the remote and profile folders and `600` for each file. On Windows, restrict access to the account running Nimba.

Save the host settings in `~/.nimba/remote/host/profile.json`. Replace the example address, checkout path, full commit ID and SHA-256 fingerprint of the client certificate.

```json
{
  "project": "billing",
  "root": "/srv/billing",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "host": "10.0.0.5",
  "port": 8443,
  "peers": [{
    "id": "ci",
    "fingerprint256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "scopes": ["start", "observe"]
  }],
  "allow": [{
    "kind": "flow",
    "name": "ci_validate_source",
    "target": "validation",
    "org": "dev"
  }]
}
```

Run `nimba remote serve host` on the host. For loopback only, omit the `host` field from `profile.json`. For remote access, restrict inbound connections to the intended clients. Keep the profile folder between restarts. Its receipts prevent duplicate submissions.

## Submit from CI

Save `~/.nimba/remote/ci/profile.json` on the client. Use the host’s HTTPS origin, project and commit.

```json
{
  "url": "https://runner.example.org:8443",
  "project": "billing",
  "revision": "0123456789abcdef0123456789abcdef01234567"
}
```

Generate a UUID once for each intended run and save it with the CI job. Reuse it if the submission loses its response. A new UUID starts a separate run.

```bash
turn=$(node -p 'crypto.randomUUID()')
nimba remote run ci flow ci_validate_source --target validation --turn "$turn"
```

`run` waits and exits zero only on success. Use `start` for immediate return. If the gateway reports an uncertain submission, check `nimba remote list ci` and the host history before submitting anything new.

| Action | Command |
| --- | --- |
| Inspect a run | `nimba remote status ci <id>` |
| Read events | `nimba remote events ci <id> --after 0` |
| Request cancellation | `nimba remote cancel ci <id>` |

Pass the last event’s `seq` to `--after` to continue. The `observe` scope covers the project’s remote runs across peers. Grant `cancel` separately to clients that may stop those runs. Salesforce may finish work it already accepted.

## TypeScript

```ts
import { remote } from 'nimba'

const client = await remote('ci')
const run = await client.start({
  kind: 'flow', name: 'ci_validate_source', target: 'validation', turnId: crypto.randomUUID()
})
console.log(await client.get(run.id))
```

Remote runs follow the [background task restrictions](daemon.md#limits). The gateway accepts no shell commands, option overrides or repair decisions. Interactive repair is disabled. Review failures on the host.
