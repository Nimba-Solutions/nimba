# Project plugins

Install one package to add tasks, flows, a local HTML page or code that runs in the project daemon. Use [sources](architecture.md#other-repositories) when you only need to reuse another project's task and flow definitions.

## Try the org inspector

From a project with a `nimba.yml`, install the [example folder](../examples/plugins/org-inspector) from a local copy of Nimba. Replace the path with yours and `dev` with a connected org alias.

**Review the package and its dependencies before granting access.** Daemon code runs as your user. Permissions govern access to Nimba APIs. A module can also use Node.js to read files, access the environment or start processes. Declarative flows can call existing project tasks. Remote runs reject plugins with daemon code.

```sh
nimba plugin install /path/to/nimba/examples/plugins/org-inspector
nimba plugin list
nimba flow run inspector_intro
nimba action run org_summary --org dev
nimba plugin ui org-inspector
```

The flow prints instructions. The action reads the type and namespace of a connected org. The last command prints the path to the verified HTML file. Opening it is optional.

## Share a plugin

Commit `nimba.yml` and `nimba-plugins.lock`. The project records the name and version under `plugins:`. The lockfile pins the installed contents, including dependencies. Each user approves the package in each checkout. An environment overlay cannot change the list.

| Goal | Command |
|---|---|
| Install from public npm | `nimba plugin install <package>@<version>` |
| Restore pinned packages | `nimba plugin install` |
| Change a version | `nimba plugin update <package>@<version>` |
| Refresh a local copy | `nimba plugin update ./path/to/plugin` |
| Remove from the project | `nimba plugin uninstall <package>` |

For a local plugin, supply its directory again on a new machine. The lockfile omits your local path. Registry installs require an npm version that supports restricting dependency sources. Installation skips lifecycle scripts. If npm resolves different dependencies, restore the original contents or review an update.

Use `--json` for machine-readable output. Without a terminal, installation stops if a package needs approval. Use `--trust` only after reviewing all affected packages. It approves every requested permission for that operation.

## Write a plugin

Match the name in `nimba.plugin.yml` to the name in `package.json`. Include only the contributions you need.

```yaml
name: org-inspector
contributes:
  tasks: tasks.yml
  flows: flows.yml
  ui: index.html
daemon:
  entrypoint: main.mjs
  api: "^1.0.0"
  permissions: [actions.register]
```

Paths are relative to the package. Task and flow files map names directly to definitions. Use built-in Nimba classes and unique names. Omit `daemon` for a package that only supplies definitions or HTML.

The first daemon run calls `activate(api)` for every approved daemon plugin, even if the run uses none of its features. The daemon verifies installed contents before each run. Keep state inside that function. Register cleanup with `api.onDispose(fn)` or return a cleanup function. A changed project configuration can cause reactivation. The daemon finishes active work before unloading plugins.

| Permission | API |
|---|---|
| `actions.register` | Register a named read or write action with `api.actions.register({ name, effect, run })`. The handler receives the connected org, JSON input object and cancellation signal. Return JSON. CLI and MCP clients can call the action. |
| `guards.register` | Register a named Salesforce request guard with `api.guards.register({ name, before })`. An optional `appliesTo` selects requests. The guard can refuse a request by throwing. |
| `models.register` | Call `api.models.register('team', factory)`. The factory receives `{ model, signal }` and returns a Flowkit model provider. Honor cancellation in each request. |
| `services` | Share a service with other approved plugins using `api.services.provide(name, value)`. Flowkit revokes it on unload. |

For TypeScript, import the `NimbaPluginApi` type from `nimba`. See the [example action](../examples/plugins/org-inspector/main.mjs).

To select the registered provider for [automatic fixes](recover.md), set the provider and model together in `nimba.yml`.

```yaml
fix_options:
  provider: plugin:team
  model: team-model
```

For a single environment, set `NIMBA_AI_PROVIDER=plugin:team` and `NIMBA_AI_MODEL=team-model`. The provider must be available in the local daemon. Keep credentials out of the project.
