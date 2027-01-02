# Nimba

Connect a coding agent to a Salesforce project. Inspect org data, change metadata and run project flows through MCP, the CLI or TypeScript. See [feature status](docs/status.md).

## Get started

Install [Nimba v0.0.10](https://github.com/Nimba-Solutions/nimba/releases/tag/v0.0.10) with Node.js 22.18 or later and npm.

```sh
npm install -g --ignore-scripts https://github.com/Nimba-Solutions/nimba/releases/download/v0.0.10/nimba-0.0.10.tgz
```

Open a trusted Salesforce project or an empty folder. The [setup wizard](docs/setup.md) detects Salesforce DX, CumulusCI and existing Nimba projects.

```sh
nimba init
nimba doctor --mcp
```

Choose **Plan** to inspect flows and run history or **Owner** to let your coding agent run tasks and flows. Restart the selected client in the project folder. To explore from the terminal, run `nimba flow list`.

[Verify the download](docs/installation.md) · [Inspect work and plugins](docs/inspection.md) · [Send feedback](docs/feedback.md) · [Privacy controls](docs/privacy.md)

## Find existing metadata

Search saved files across Salesforce DX packages and trace references before changing a field. [Local metadata search](docs/metadata.md) works offline.

```sh
nimba metadata search "renewal date" --object Contract
nimba metadata impact Contract.Renewal_Date__c --depth 2
```

## Connect an org

Nimba uses Salesforce CLI authorizations for org connections. Browser login requires `sf`. [Metadata Grounding](docs/bridge.md#find-existing-metadata) requires a separate OAuth token file.

```bash
nimba org connect customer                     # log in to a production org in the browser
nimba org connect uat --sandbox                # log in to a sandbox
nimba org connect acme --login-url https://acme.my.salesforce.com
nimba org connect old --org my-alias           # name an org that sf already knows
```

Org names are project-specific unless you add `--global-org`.

In CI, authenticate with `sf org login jwt` or `sf org login sfdx-url`, then pass the alias or username to `--org`. To create scratch orgs, add `--set-default-dev-hub` when logging in to the Dev Hub.

## Run a flow

```yaml
# nimba.yml
flows:
  setup:
    steps:
      1: { task: deploy }
      2: { task: assign_permission_sets, options: { api_names: Sales_Manager } }
```

```bash
nimba task list
nimba flow info setup
nimba flow run setup --org my-scratch
```

By default, Nimba asks before writing to a sandbox or production org. Override the policy in `nimba.yml`.

```yaml
writes: { sandbox: allow, production: deny }
```

## Use named scratch orgs

Define `dev` in `orgs/dev.json`. Nimba creates the org on first use, reuses it until expiry and recreates it on demand.

```bash
nimba flow run dev_org --org dev
nimba org list
```

Optional settings in `nimba.yml` control the lifetime, setup flow and Salesforce release.

```yaml
orgs:
  scratch:
    dev:
      days: 14              # defaults to 7 for dev, 1 for others
      setup_flow: dev_org   # runs once, right after Nimba creates the org
      release: preview      # or previous, while the Dev Hub is on another release
```

Run `nimba org scratch dev test2` to name a second org that uses the `dev` definition. Nimba creates `test2` on first use.

## Find out what went wrong

`nimba error info` shows the last command’s error and stack trace locally. `nimba error gist` previews a summary with the command group, versions, timestamps and failure status. Use `nimba error gist --publish <digest>` to share that summary. Anyone with the link can read it. See [privacy controls](docs/privacy.md).

## Move from CumulusCI

Run `nimba import` beside `cumulusci.yml`. It writes `nimba.yml`, leaves the original intact and reports anything it could not convert. Nimba runs without CumulusCI. [Replace custom Python tasks](docs/project-tasks.md).

**Review incomplete flows before running them.** Unconverted tasks and their callers remain as comments. Other steps can still run, and a commented override leaves the built-in task or flow available. Plans with missing checks stop before the first step. Fix and uncomment each entry in place.

| Import option | Effect |
| --- | --- |
| `--dry-run` | Preview the conversion without writing files, even with `--overwrite`. |
| `--overwrite` or `--force` | Replace the entire `nimba.yml`, discarding your edits. |
| `--json` | Print a machine-readable report. With `--gist`, it includes `gistUrl`. |
| `--gist` | Share a Markdown report without the YAML files. Anyone with the link can read the names, reasons and suggested fixes. |

For gist uploads, supply a token with gist access through `GITHUB_TOKEN` or `nimba service connect github`. Retry a failed upload with `nimba import --dry-run --gist`.

## Validate Salesforce changes in CI

The [GitHub Actions setup guide](https://github.com/Nimba-Solutions/nimba-actions) covers PR checks, beta builds and stable validation. Require reviewers on **Promotion Validation** to gate promotion.

Run `nimba flow run ci_validate_source --org feature --delete-org` to test source in a project scratch org. This flow skips GitHub release and merge operations.

With `--json`, a failed task's `step.end` event includes a `diagnostic` array. A deployment failure can identify the component, a missing symbol and a location relative to the deployment. An Apex failure can identify the test method. Other failures report `TASK_FAILED`. An empty array means the failure exceeded the 32-item limit. The separate `reason` field can contain assertion text and other project data. Keep raw events private.

Use [`--fix`](docs/recover.md#resume-a-local-run) to retry a deployment after a verified Apex fix or [`nimba recover`](docs/recover.md#diagnose-a-pull-request) to diagnose a failed PR from its report.

### Unlocked packages

`ci_build_unlocked_feature` creates a separate test package. `ci_build_unlocked` builds a beta. Both use the Dev Hub and leave promotion to a separate step. With `--json`, export the version and dependencies using `--output version-id=1.subscriber_package_version_id --output dependencies=1.dependencies`. Only selected package IDs, version numbers and dependency IDs can be exported.

Pass the returned values to `ci_test_package` with `-o install_managed.version=<04t ID>` and `-o update_dependencies.dependencies=<JSON array>`. The flow requires a fresh installation and passing Apex tests. Review the exact version before using `ci_promote_unlocked`.

**Only for approved package jobs**, `--org <Dev Hub alias> --package-hub-id <00D ID>` authorizes the built-in build or promotion operation on that Dev Hub. A project rule that denies writes still applies. Promotion with `--package-hub-id` also requires `-o promote_package_version.version_id=<04t ID>` and `-o promote_package_version.expected_package_id=<0Ho ID>`. Nimba checks the package against the Dev Hub before promotion.

## Use Nimba from an AI agent

`nimba mcp` serves the project in the current folder over MCP. The agent can list and run tasks and flows, and query an org. The project’s write policy still applies.

Use `nimba init --sf-skills` to [link Salesforce skills](docs/setup.md#link-salesforce-skills) in your agent instructions. Ask your agent to [search local metadata](docs/metadata.md) before adding a field or flow.

The [project daemon](docs/daemon.md) runs tasks and flows for the CLI, Codex, CI and the TypeScript SDK. [Delegate a session](docs/sessions.md), [set permissions and choose a model](docs/settings.md), [install a plugin](docs/plugins.md), [register Salesforce actions](docs/bridge.md) or [run CI on a remote host](docs/remote.md).

## Publish a flow

The release folder contains the flow and its files.

```bash
nimba publisher publish setup --version 1.0.0 --out releases/1.0.0
nimba publisher install releases/1.0.0 --org customer
```

Rerun the install command to resume after the last completed step. If repeating an interrupted step could cause harm, Nimba asks you to check the org first.

Customers can also install a release from [the Publisher website](docs/publisher.md).
