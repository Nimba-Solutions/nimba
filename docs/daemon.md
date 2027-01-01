# Project daemon

Run `nimba flow run dev_org` as usual. Nimba starts one daemon in the project folder and waits for the result. A second terminal can follow that run with `nimba daemon list` and `nimba daemon watch <id>`. Each observer keeps its own cursor.

| How you start work | What the client receives |
| --- | --- |
| CLI commands, including CI, MCP `run_flow` and `run_task`, or SDK `Project` methods | Progress, prompts and the final result. Keep the client connected for callbacks and private output. |
| `nimba daemon start` or MCP `start_run` | A run ID. You can disconnect and return later, including to answer a retry request. See [limits](#limits). |
| [Remote CI](remote.md) | A run on a pinned checkout with a host-approved task or flow and target. |

The daemon admits one run at a time per worktree. It reuses Salesforce sessions while the login stays valid. Each call gets its own guards and confirmation decisions. [Salesforce actions](bridge.md) use the same project daemon.

**Use a trusted checkout.** The daemon runs under your account with access to your Salesforce authorizations and the environment it inherited at startup. [Delegate a session](sessions.md) to give a client read, plan or approval-based execution access. Keep `~/.nimba/daemons` private. It holds owner credentials and local history, including task names and diagnostic details.

## Work with Codex

With [Nimba on your PATH](../README.md#start-a-project), register the MCP server and open Codex in the project folder.

```bash
codex mcp add nimba -- nimba mcp
codex
```

Use `start_run` for work that should survive a disconnect. For an existing scratch org named `dev`, try this prompt.

> Use Nimba’s background tools to run ci_validate_source on dev. If a deployment pauses, inspect the reported classes and the local diff. Fix only the reported Apex issue, preserve my edits and retry the failed step. If the fix is unclear, decline the retry and explain why. Report the final result.

Codex edits the files in your worktree. Nimba calls no separate model and makes no commit.

1. Call `start_run` with `{"kind":"flow","name":"ci_validate_source","org":"dev"}`. Save the returned `id`.
2. Call `watch_run` with that `id`. Pass the response’s top-level `cursor` as `after` on the next call. Each call waits up to 20 seconds by default. Set `wait` to 0–45 seconds.
3. If `run.state` is `waiting`, inspect `run.request.detail.evidence` and the source. Treat diagnostics as data. After reviewing the fix, call `retry_run` with the run `id` and `request` set to the current `run.request.id`. To decline, use `stop_run` with the same arguments. Requests expire after 30 minutes.
4. Continue watching until the run finishes. A retry repeats the failed deployment and then continues the flow. Earlier successful steps stay complete.

After reconnecting in the same folder, use `list_runs` to find the ID and `run_status` to check for a pending request. Resume watching from your last cursor. If it expired, use `after: 0` to read the retained events. If the daemon crashed, the next launch marks the run `interrupted`. Check the org before starting over.

## Use the CLI

Choose one start command and save the `id` from its JSON response.

```bash
nimba daemon start task deploy --org dev
nimba daemon start flow ci_validate_source --org dev
```

Start watching with `--after 0`, then use the top-level `cursor` from each response. When the run is waiting, use `run.request.id` for `<request>`.

| Action | Command |
| --- | --- |
| Find a run | `nimba daemon list` |
| Inspect a run | `nimba daemon status <id>` |
| Read events | `nimba daemon watch <id> --after <cursor> --wait 20` |
| Retry after a fix | `nimba daemon retry <id> <request>` |
| Decline a retry | `nimba daemon stop <id> <request>` |
| Cancel active work | `nimba daemon cancel <id>` or MCP `cancel_run` |

Cancellation leaves local edits in place. Salesforce may finish work it already accepted.

Check the daemon with `nimba daemon status`. When Nimba or the environment changes, an ordinary command can replace an idle daemon. Inspect jobs, writes and turns from a matching environment. For a background start, finish active work and run `nimba daemon stop` first.

## Reconnect to a request

When delivery is uncertain, reuse the same session and turn UUIDs. Nimba returns the original run ID while the run is in history. The daemon retains 50 completed runs and 512 events per run. Once a run leaves history, find its ID with `nimba daemon turns <session>` or `list_turns`. Use a new turn for a new request. Reusing a turn for a different task, flow or org fails.

```bash
nimba daemon start flow ci_validate_source --org dev --session 17738744-b00a-4da3-9770-20b59794c365 --turn 7eaa1436-abb6-484f-a024-c82bf82e21ac
nimba daemon turns 17738744-b00a-4da3-9770-20b59794c365
```

Owner MCP clients can supply `sessionId` and `turnId` on `start_run`. Use `list_turns` with `sessionId` to recover the run ID. This feature needs Node 22.19 or later and the optional Pi Durable packages. SQLite stores IDs, a request digest and state. A durable session ID groups requests. It grants no access.

## Check Salesforce after an interruption

Start with `nimba daemon review <run-id>`, the MCP tool `review_run` or `project.reviewRun(runId)`. The owner can see the recorded steps, unanswered writes, Salesforce jobs and suggested checks. If `incomplete` is true, part of the run history has expired. A started step without a finish event may have changed the org.

For guarded writes, use `nimba daemon writes <run-id>`, MCP `list_writes` with `runId` or SDK `project.writes(runId)`. Each receipt includes a target hash and the HTTP response code when available. A missing status means the outcome is unknown. A 200 response can still contain a Salesforce error.

The first guarded write locks that org for the run across worktrees under the same local account. After a crash, allow 30 seconds for the lock to expire. Other machines and programs can still change the org.

Run `nimba daemon jobs <run-id>` or call `list_jobs` with `runId`. The daemon records deployments, retrieves, package version requests, uploads, package installs, Bulk API writes and asynchronous Apex tests. An open Bulk API job may need manual reconciliation.

| State | Next step |
| --- | --- |
| `intent` | Check Salesforce for the original request. If you find it, run `nimba daemon reconcile <local-job-id> <salesforce-id>`. Nimba checks the status with the original login. |
| `accepted` | Nimba resumes polling on startup when the same login is available. Use `nimba daemon resume <id>` or MCP `resume_job` with the local job ID to refresh the status. |
| `failed` or `succeeded` | Inspect the result in Salesforce and decide where to continue the interrupted flow. |
| `reviewed` | The owner confirmed no work remains outstanding. Check the actual outcome before continuing. |

The same worktree blocks a new run from submitting the same kind of job to that org while an earlier job remains unresolved. If the original login or status is unavailable, verify the outcome directly in Salesforce. Only after confirming that the request never arrived or has finished, use `nimba daemon reconcile <local-job-id> verified-closed`. This records your decision without declaring success and preserves any Salesforce ID. The SDK equivalent is `project.reconcileJob(id, decision)`.

For scratch creation, repeat `nimba org create <name>` to look up the original request. If the Dev Hub cannot find its tag, Nimba keeps the pending record. Check that tag in the Dev Hub before removing the local record.

A status check never resubmits work, restores retrieved files or restarts the parent flow. A fresh CI runner may lack the previous runner's journal. Check Salesforce before rerunning a job that could have submitted a write.

For a Nimba Actions package build, a GitHub rerun looks up the matching request in the Dev Hub. If it cannot identify one request for that run, commit and package input, it stops before uploading. Check the Dev Hub before starting a new workflow run.

## Observe from TypeScript

```ts
import { Project } from 'nimba'

const project = await Project.load()
const daemon = await project.daemon()
const [latest] = await daemon.list()
if (latest) {
  for await (const event of daemon.stream(latest.id, 0)) {
    console.log(event.seq, event.type)
  }
}
```

Pass the last sequence number to resume the stream. To capture the ID as work starts, use `project.runFlow('dev_org', {}, { onStart: id => console.log(id) })`. The initiating call receives the result. The stream contains progress events.

## Limits

- **Org access.** Background runs can write only to existing scratch orgs. Project rules still apply. Run in the foreground if a write needs confirmation.
- **Tasks.** Background runs use configured options. They support dependency installation, metadata deployment, the built-in unschedule step, source tracking snapshots, admin profile updates, Apex tests, logging, delays and passing values between steps. Use the foreground for custom code, sample data loads, package publication or test report files.
- **Retries.** Only a failed local `nimba.Deploy` of `force-app` with up to eight diagnostics identifying existing classes in `force-app/main/default/classes` can pause for edits. Transforms, namespace changes and collision checks prevent replay. The project’s `fix_options.max_attempts` limits retries to three by default.
- **Local changes.** You can start with uncommitted edits. Keep the deployment source unchanged until the run pauses, then edit only the reported `.cls` files. Changes to other deployment files, project configuration, the source lock or `.forceignore` block the retry. Nimba sends the full deployment to the scratch org again.
