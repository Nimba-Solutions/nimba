# Inspect work in progress

Run `nimba status` from the project directory to see active and interrupted runs. If the [daemon](daemon.md) has stopped, the command reports that and leaves it stopped. Use `nimba status --json` in scripts.

The project owner can see sessions, pending approvals and unresolved Salesforce jobs. Check these before repeating a run.

| Status | Next step |
|---|---|
| Pending approval | Run `nimba session pending` to review the requested operation and session. |
| Waiting run | Run `nimba daemon status <run-id>` to read the retry request. |
| Interrupted run | Run `nimba daemon review <run-id>` to check for unanswered writes. |
| Job in `intent` | Nimba recorded a submission attempt without a confirmed job ID. Check Salesforce before retrying. |
| Job in `accepted` | Run `nimba daemon resume <job-id>` with the local ID to refresh the job without resubmitting it. |

## Review a plugin before installation

`nimba plugin search inspector` sends the search terms to public npm and lists packages tagged `nimba-plugin`. Publishers choose that keyword. Anyone can use it.

Inspect a specific version with `nimba plugin inspect <package>@<version>` or supply a local folder. From the Nimba repository, try the [example plugin](../examples/plugins/org-inspector).

```sh
nimba plugin inspect ./examples/plugins/org-inspector
```

Inspection resolves dependencies in a temporary directory with lifecycle scripts disabled. It reports the bundle hash, requested permissions, tasks, flows and whether the plugin provides an HTML page. It leaves project files and approvals unchanged.

Review the code and dependencies before [installing](plugins.md). Compare the integrity hash at installation with the one you inspected. Daemon code runs with your account’s privileges.
