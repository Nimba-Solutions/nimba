# Register Salesforce actions

The daemon exposes the native `query` action by default. A project administrator can add selected Salesforce CLI commands and tools from a Salesforce-hosted MCP server. Only register operations that every caller of this project’s daemon may request. Review the plugin, the command’s effects and the data its result can expose.

## Choose the settings file

From the project root, print the path of the settings file.

```sh
nimba action config
```

Create the directory and file outside the checkout. Restrict write access to the administrator. Moving the project changes the filename because Nimba uses the canonical project path.

## Declare the allowed operations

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

Set `effect` to `write` for any operation that can change the org. The action guards check the declared effect before execution. Salesforce request guards also apply. They conservatively treat CLI processes and hosted MCP POST requests as writes, so a read action can still require approval.

**Salesforce CLI.** Nimba starts the registered command without a shell, supplies the connected username and requests JSON. Only a successful JSON envelope returns its `result`. To expose a flag, add an entry such as `"flags": { "format": { "flag": "format", "choices": ["short", "long"] } }` to the command. Each declared flag requires one of its listed values. Keep secrets out of arguments.

**Hosted MCP.** The path is relative to the connected Salesforce instance. The server must support stateless MCP with JSON responses. Each declared parameter is required and accepts a `string`, `integer` or `boolean`. The caller supplies values only. Nimba rejects undeclared inputs.

## Check the registration

List the actions, then try the example hosted tool against a test org.

```sh
nimba action list
nimba action run hosted_find --org dev --input '{"count": 5}'
```
