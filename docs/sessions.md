# Delegate access to a Nimba daemon

Use a separate session for each local client that should observe, plan or request work in a trusted project. The owner keeps control of approvals, cancellation and shutdown.

| Mode | Access |
|---|---|
| `read` | List project runs, inspect their status and follow shared history, including diagnostic details. |
| `plan` | Read access plus a static list of flow steps. Planning leaves conditions unevaluated and hides task options. |
| `execute` | Plan access plus requests to start background tasks and flows. Each distinct request needs owner approval. |

**Keep the owner account private.** A delegated token limits access through the daemon protocol. A program with unrestricted access to the owner’s account can still read discovery credentials, change files or run other tools. Use operating system isolation for untrusted code. All sessions can see shared run history. Use a separate worktree for private runs.

## Issue a credential

In the project folder, run this command as the owner. Choose a new file in a private directory outside the checkout.

```sh
nimba session issue execute --max-runs 3 --minutes 60 --file ../worker.token
```

The command starts the daemon if needed and returns a session ID and file path. The token stays in the file. Unix permissions are owner-only. Windows inherits directory access controls. Do not commit, log or paste the token.

In a second terminal in the same project, set the file for the delegated client. In PowerShell use `$env:NIMBA_SESSION_FILE = (Resolve-Path ../worker.token).Path`. In Bash use `export NIMBA_SESSION_FILE="$PWD/../worker.token"`.

```sh
nimba session whoami
nimba session plan ci_validate_source
nimba daemon start flow ci_validate_source --org dev
```

Use an existing scratch org created by this project. Org runs require a clean Git checkout with no ignored files, links or submodules. Use short, simple project names for tasks, flows and orgs. A run without `--org` has no target, even if the project has a default org.

The worker receives a pending request ID and exits without starting the run. A worker can issue a child session with the same or narrower mode. A child expires no later than its parent. The default lifetime is one hour. The CLI accepts up to 30 days.

## Share a run limit

The example gives the worker and all its descendants three runs in total. A child can set a tighter limit. Run `nimba session budget` to see the remaining allowance. Omitting `--max-runs` leaves any inherited limit in place.

Each admitted run counts even if it fails or gets cancelled. Pending requests and busy workspaces consume neither a run nor a one-time approval. Restarting the daemon preserves the count.

## Reserve the workspace

The project daemon runs one job at a time. To keep the workspace available for a particular execute session between jobs, run these commands as the owner.

```sh
nimba session reserve <session-id> --minutes 15
nimba session leases
```

While reserved, only that session can start work. Even the owner must release the workspace before starting another job. The session still needs approval. You can transfer or release a reservation only while the workspace is idle.

```sh
nimba session transfer <lease-id> <next-session-id>
nimba session release <new-lease-id>
```

Transfer returns a new lease ID and keeps the original expiry. Reservations end on expiry, revocation or daemon restart. An active job keeps the workspace until it stops.

## Review and decide

Use the owner terminal without `NIMBA_SESSION_FILE`.

```sh
nimba session list
nimba session pending
nimba session preview flow ci_validate_source --org dev
```

Confirm the requesting session ID and operation. Review the project and target. Compare the preview fingerprint with the pending fingerprint. If either the intended action or fingerprint differs, decline the request. The fingerprint covers the request, daemon version, environment digest, configuration and settings revisions. With an org it also covers the scratch identity and Git revision.

```sh
nimba session decide <request-id> once
```

| Decision | Effect on matching requests from that session |
|---|---|
| `once` | Admit the next request once. A failed run consumes the approval. |
| `session` | Admit requests until daemon restart or credential expiry. |
| `persistent` | Admit requests across daemon restarts until credential expiry. |
| `deny` | Refuse that request until credential expiry. |

The worker repeats the original start command after approval. It receives a run ID and can follow it with `nimba daemon watch <run-id>`. A different request requires a separate decision. Pending requests survive daemon restarts. If the daemon stops, the owner can start it again with `nimba session list`. Clients reconnect with the same file. Interrupted work is never replayed automatically.

## Revoke and audit

```sh
nimba session revoke <session-id>
nimba session audit
```

Revoking a session invalidates descendants, removes outstanding grants, disconnects streams and signals running work to cancel. Salesforce can finish operations it already accepted. Delete unused token files separately. The daemon keeps the most recent 1,000 authorization events in its private project directory. Public operation labels and fingerprints identify requests without copying their arguments into the audit log.

## Client boundaries

Each delegated run starts in a separate process with a one-hour deadline. The worker asks the daemon to recheck access before flow steps and guarded Salesforce requests. It shares the owner's operating system account and project files. Use trusted projects only.

With `NIMBA_SESSION_FILE` set, `nimba mcp` exposes run observation tools. Planners also get `plan_flow`. Workers also get `start_run`. The SDK can use `await connectDaemon()` from `nimba` with the same environment variable. An invalid file or stopped daemon never falls back to owner access.

Delegated runs use the [background task restrictions](daemon.md#limits) and require a project without executable plugins. They cannot run foreground callbacks, submit custom options, use automatic recovery or attach durable turn IDs. Static planning reads project and built-in flow declarations. It cannot expand arbitrary source or plugin code. [Remote CI](remote.md) has its own authenticated peer permissions.
