# Runtime settings

Use `nimba settings list` in a checkout to see what Nimba will allow, which source set each value and which overrides it ignored. The command reads settings without activating plugins.

## Set a limit

```sh
nimba settings set scripts deny --user --preview
nimba settings set scripts deny --user
nimba settings list scripts
nimba settings reset scripts --user
```

Without `--user`, a change applies to your copy of the current project. With `--user`, it applies across your projects. Both scopes live under `~/.nimba/settings` outside the checkout. The project scope follows the canonical directory. Another checkout has its own settings.

| Setting | Effect |
|---|---|
| `scripts` | Controls project task imports, command tasks, org shells, the Salesforce CLI bridge and external tools such as Robot and web login. |
| `apex` | Controls anonymous Apex requests through Nimba’s Salesforce connection. |
| `plugins` | Controls approved daemon code. Denial blocks runs in projects that require executable plugins, so their guards cannot silently disappear. Declarative plugins still work. |
| `modelData` | Controls automatic fix and semantic search requests, including requests to local models. |
| `metadataCache` | Allows the daemon to read and write the [local metadata index and document vectors](privacy.md#local-metadata). |
| `embeddingModel` | Names an installed Ollama model for [semantic search](metadata.md#search-by-meaning). No model is selected by default. |
| `maxRequests` | Caps model calls in a single daemon run. A semantic search uses one call for the query and one per batch of up to 32 uncached components. Choose a positive integer. Each provider’s built-in limit still applies. |
| `model` | Selects a recovery provider and model together. |

The five permission settings default to `allow`. A denial at any scope wins. Other checks still apply, including plugin trust and [org write rules](bridge.md). The smallest request cap wins. Resetting a limit removes only the selected override.

An allowed program or plugin runs as your account. It can make requests outside Nimba. To restrict those paths, deny `scripts` and `plugins` too. These checks do not isolate processes or filter arbitrary network traffic.

## Choose a model

```sh
nimba settings set model '{"provider":"openai","model":"gpt-4.1-mini"}'
nimba settings list model --json
nimba settings reset model
```

For automatic fixes, model selection follows this order, highest priority first.

1. `NIMBA_AI_PROVIDER`, `NIMBA_AI_MODEL` and `NIMBA_AI_ENDPOINT` in the client environment.
2. Your checkout preference.
3. Your user preference.
4. The run’s `fix_options` in [recovery configuration](recover.md).
5. The default OpenAI model, `gpt-4.1-mini`.

Only `openai-compatible` accepts an endpoint. Choose HTTPS or a local loopback address. Keep credentials in `NIMBA_AI_KEY`. The settings commands and connected clients can display model names and endpoints.

Nimba checks permissions before the covered operation. A model change during recovery stops the next request to the old route. A lower cap applies to the remaining work. Running processes, loaded code and requests already sent can finish. Stop the daemon to unload plugins immediately after active work ends.

## Apply runner limits

Set `NIMBA_POLICY` in the trusted runner environment. This example blocks scripts and model requests.

```yaml
env:
  NIMBA_POLICY: '{"scripts":"deny","modelData":"deny"}'
```

The variable accepts permission settings and `maxRequests`. Invalid fields stop execution. Keep the runner environment under trusted control. A local user who controls the process can change its environment. Separate CI processes have separate request counts.

## Inspect and automate

MCP clients can call `list_settings` to inspect the daemon’s choices. To edit, use the local CLI or the TypeScript SDK. Add `--json` for values, sources and the two scope revisions. Pass `--revision` with the revision for the scope you intend to change. A stale revision stops the write.

```ts
import { settings, changeSettings } from 'nimba'

const root = process.cwd()
const { project } = settings(root)
const patch = { maxRequests: 3, modelData: 'allow' }
const preview = changeSettings(root, 'project', project, patch, true)
// After reviewing the preview, save against the same revision.
changeSettings(root, 'project', project, patch, false)
```

A patch value of `null` resets that setting. Nimba validates the whole patch before saving. On Windows, settings inherit the directory’s access controls. If an interrupted writer leaves a lock directory, verify that no writer is active before removing that lock.
