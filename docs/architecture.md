# Architecture

Nimba is [flowkit](https://www.npmjs.com/package/@db-lyon/flowkit) plus Salesforce. flowkit loads the YAML, runs tasks and flows, and wraps operations in guards. Nimba adds orgs, Salesforce tasks and releases. A general feature that is missing goes into flowkit.

| Layer | What it does |
|---|---|
| `src/policy.ts` | Flowkit resolves [runtime settings](settings.md) and stores private preferences. Nimba checks permissions and accounts for model requests in each daemon run. |
| `src/plugins.ts`, `src/daemon/plugins.ts` | Flowkit verifies [plugin packages](plugins.md) and manages their lifetime. Nimba checks task definitions and registers Salesforce actions, request guards and model providers for each project. |
| `src/errors.ts`, `src/options.ts` | Errors, and the reading of task options. |
| `src/json-file.ts` | Changes a file in the user's `.nimba` folder that several processes share. |
| `src/network.ts` | Repeats what a lost connection or a busy server failed, when that is safe. |
| `src/salesforce` | Connects to an org, and passes every request through guards. |
| `src/services` | Keeps the logins of GitHub, Marketing Cloud and a project's own services in the keychain of the operating system. |
| `src/github`, `src/packages` | Read and change a GitHub repository: releases, tags, branches and release notes. Compare and install package versions, and resolve dependencies. |
| `src/datasets` | Reads a dataset and its mapping, and plans a load or a capture. |
| `src/grounding` | Index Salesforce source, parse Apex and SOQL, compare fields and dependencies with an org and stage selected files for validation. Flowkit ranks search results and traverses dependencies. |
| `src/metadata` | Prepares, deploys and retrieves metadata files, with namespace tokens and transforms. |
| `src/conditions` | Reads and decides `when` conditions. |
| `src/tasks` | One file for each kind of task. Each task is a flowkit task. |
| `src/orgs` | Names a project's orgs, and creates and deletes its scratch orgs. |
| `src/publisher` | Freezes a flow as a release, checks an org, and installs the release. |
| `src/import` | Converts a `cumulusci.yml`, and offers CumulusCI's standard flows. |
| `src/config.ts` | Reads `nimba.yml`, and the other repositories it uses. |
| `src/task-files.ts` | Lets a project's own task files import Nimba. |
| `src/project.ts`, `src/releases.ts` | Run tasks and flows, and install releases. |
| `src/recovery` | Identifies Salesforce failures and checks proposed changes. |
| `src/daemon` | Routes project execution to Flowkit and enforces Salesforce policy. |
| `src/mcp.ts` | Serves a project to an AI agent. |
| `src/cli`, `src/index.ts` | The command line and the TypeScript API. |

`tests/architecture.test.ts` groups these rows into layers. Files can import from their own layer or a lower one.

`hosted` holds the website and the worker of [Nimba Publisher](publisher.md). It imports from `src`, and `src` never imports from it.

## Execution ownership

The [project daemon](daemon.md) runs tasks, flows, org operations, recovery and local Publisher installs. The CLI, MCP and public `Project` SDK submit requests. Help, planning and local configuration stay in the client. Hosted Publisher embeds a private Flowkit runtime per claim. PostgreSQL holds the lease and installation journal.

Flowkit owns discovery, admission, callbacks, streaming, cancellation and run history. Nimba loads the project for each run, classifies Salesforce sessions and checks the target and CI evidence. The local client handles prompts. Other clients can observe events or answer a pending background retry.

Three records serve different purposes. A Flowkit run records local execution. An optional Pi Durable turn maps a repeated request to that run. Nimba records Salesforce submission intent and accepted job IDs separately. After a crash the local run becomes interrupted. The daemon can poll accepted jobs without repeating a write.

## Every request passes the guards

`Org` wraps the one function that all Salesforce libraries send requests through. A guard sees each request before it leaves and can stop it.

- The background guard blocks writes outside scratch orgs, even if the project allows them.
- The cancel guard stops the requests of a run that was cancelled. An install can still release its lock on the org.
- By default, Nimba asks before writing to a sandbox or production org.
- The write journal saves each write before it is sent, and its answer after.

A request that Nimba cannot classify counts as a write.

A read is sent again when the connection drops or Salesforce is busy. A write is sent again only if it never left, because a lost answer does not say whether Salesforce did it.

## One definition for each task

A task class holds its options, its description and its code. If a release may run it, the class also says which files it needs and whether it is safe to repeat. To add a task, add its class to `src/tasks/index.ts` and its name to `src/library.yml`.

An install runs the same task classes as `nimba flow run`.

## CumulusCI projects

`src/import/classes.ts` maps each CumulusCI class to a Nimba task. The import reads the options and outputs a task supports from its class, so a new task needs only a row in that file and an entry in `src/library.yml`.

`src/standard-flows.yml` is a copy of CumulusCI's tasks and flows. A standard flow appears in every project once Nimba has all its tasks. `src/library.yml` replaces the ones that Nimba runs in fewer steps, such as `deploy_unmanaged`. A flow in `nimba.yml` replaces the standard flow of the same name. It does not merge with it, because flowkit cannot yet merge steps the way CumulusCI does.

When writing `nimba.yml`, the import comments out failed tasks and steps in place. The remaining steps can run. Plans with missing checks and incomplete flows read directly from a source’s `cumulusci.yml` still stop before their first step.

## Other repositories

`sources` in `nimba.yml` names other repositories, and a step runs their tasks and flows as `name:task`. A repository that has only a `cumulusci.yml` needs `manifest: cumulusci.yml` on its source, and Nimba converts the file each time it loads the project.

A repository's tasks and flows read as they would in its own folder. They have Nimba's built-in tasks and flows beside them, and each `${project.x}` in them is a setting of that repository.

## Dependencies

`project.dependencies` in `nimba.yml` lists what the project needs, with the forms and names that CumulusCI uses. An entry `project: sfdx-project.json` stands for the dependencies in that file, and Nimba asks the default Dev Hub for versions that the file names by number.

`project.dependency_resolutions` and `project.dependency_pins` also work as in CumulusCI, with one exception. A strategy in `nimba.yml` replaces the standard one of the same name, where CumulusCI adds to it. The import writes the combined list.

`project.package.directory` names the folder with the source of the package. Without it, Nimba uses the default package directory in `sfdx-project.json`. `project.unpackaged_directory` names the folder with `pre`, `post` and `config`, and is `unpackaged` by default.

## Installs

An install keeps a log of events: a step started, a write was sent, an answer came back, a step finished. The state of each step is worked out from the log and is not stored anywhere else.

A release's checks all run before the first step, and an `error` stops the install there. A `when` is decided when its step or nested flow is reached. Both answers go into the log and hold for the rest of the install, because the install itself can change what they read.

A step that sent a write and did not finish is interrupted. It runs again only if its task is safe to repeat. Otherwise a person checks the org and settles it.
