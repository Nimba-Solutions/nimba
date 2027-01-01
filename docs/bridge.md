# Register Salesforce actions

The daemon exposes the native `query` action by default. A project administrator can add selected Salesforce CLI commands and tools from a Salesforce-hosted MCP server. Only register operations that every caller of this project’s daemon may request. Review the plugin, the command’s effects and the data its result can expose.

For a Salesforce DX project, start with [local metadata search](metadata.md). It works offline and can compare fields with an org using your existing CLI login.

## Choose the settings file

From the project root, print the path of the settings file.

```sh
nimba action config
```

Create the directory outside the checkout. If the settings file is missing, initialize it with `{}`. Restrict write access to the administrator. Moving the project changes the filename because Nimba uses the canonical project path.

## Find existing metadata

Before adding a renewal date to a contract, check whether another team already tracks it. Salesforce [Metadata Grounding](https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/metadata-grounding.html) can search fields by meaning. This integration has passed local MCP tests. Verification against a live Salesforce org is pending.

### Connect a test org

1. Connect the org in Salesforce CLI using its HTTPS My Domain URL. The examples use the alias `grounding-test`. Choose an alias that differs from your project’s scratch org names. Check that the org has Data 360 and Salesforce Catalog, and the user has API Enabled. Production requires usage-based billing.
2. Register the agent in the Headless Toolkit App and activate Metadata Grounding. Salesforce requires registration even if you already have an external client app.
3. Follow [Salesforce’s OAuth instructions](https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/postman.html) for the same org and user. Include `mcp_api` for hosted tools and `openid profile` so Nimba can verify the login.
4. Run `nimba action config --oauth`. At the printed path, create a private JSON file containing only `{"access_token":"YOUR_ACCESS_TOKEN"}`. On macOS and Linux use mode `0600`. On Windows restrict file access to your account. Replace the token when it expires.

### Review and enable tools

Run `nimba action discover --org grounding-test`. Nimba verifies the login and lists supported tools from Salesforce’s gateway. Discovery leaves the settings file unchanged.

Review the tool descriptions and schemas in `contracts`. Copy the `metadataGrounding` property into the top level of the file printed by `nimba action config`. Keep any existing `actions` array. In `metadataGrounding.tools`, delete entries you don’t want to enable. Each remaining value identifies the exact tool definition you reviewed.

| Action | Use it to |
|---|---|
| `hosted_describe_metadata` | List available metadata types or inspect one type |
| `hosted_search_metadata` | Find fields, flows or other components by meaning |
| `hosted_query_metadata` | Look up details using identifiers from the same org |

```sh
nimba action list
nimba action run hosted_describe_metadata --org grounding-test
nimba action run hosted_search_metadata --org grounding-test --input '{"query":"contract renewal date","metadataType":"CustomField"}'
```

Compare the matching fields and their parent objects. To inspect a match, pass its full identifier in the `metadataIdentifiers` array to `hosted_query_metadata`. An agent in owner mode can use `list_actions` and `run_action` for the same reads.

Nimba checks the org, username and tool definition again before sending arguments. If Salesforce changes a definition, repeat discovery and review the change before replacing its digest. Remove `metadataGrounding` to disable all three actions.

## Register CLI commands and org-relative tools

Start CLI action names with `sf_` and hosted action names with `hosted_`. Use lowercase letters, digits and underscores. The executable must resolve outside the checkout to `sf`, `sf.exe`, `sf.js` or `run.js`. On Windows, use the executable or JavaScript entry point instead of a `.cmd` wrapper.

Replace the executable path with your installed Salesforce CLI or its `bin/run.js` entry point. The hosted path and tool below are examples. Use the path and tool name configured in your org.

```json
{
  "actions": [
    {
      "name": "sf_limits",
      "transport": "sf",
      "effect": "read",
      "executable": "/opt/sf/bin/run.js",
      "command": ["org", "list", "limits"]
    },
    {
      "name": "hosted_find",
      "transport": "hosted",
      "effect": "read",
      "path": "/services/mcp/accounts",
      "tool": "find_accounts",
      "parameters": { "count": "integer" }
    }
  ]
}
```

Set `effect` to `write` for any operation that can change the org. The action guards check the declared effect before execution. Salesforce request guards also apply. They conservatively treat CLI processes and org-relative MCP POST requests as writes, so a read action can still require approval.

**Salesforce CLI.** Nimba starts the registered command without a shell, supplies the connected username and requests JSON. Only a successful JSON envelope returns its `result`. To expose a flag, add an entry such as `"flags": { "format": { "flag": "format", "choices": ["short", "long"] } }` to the command. Each declared flag requires one of its listed values. Keep secrets out of arguments.

**Hosted MCP.** The path is relative to the connected Salesforce instance. The server must support stateless MCP with JSON responses. Each declared parameter is required and accepts a `string`, `integer` or `boolean`. The caller supplies values only. Nimba rejects undeclared inputs.

## Check the registration

List the actions, then try the example hosted tool against a test org.

```sh
nimba action list
nimba action run hosted_find --org dev --input '{"count": 5}'
```
