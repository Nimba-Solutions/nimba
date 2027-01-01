# Connect a Salesforce project to your coding agent


[Install Nimba](installation.md) and open a trusted project directory. Run `nimba init`. Select clients with the arrow keys and Space. Enter advances to the next screen. Review the file list before applying. Esc or Ctrl+C cancels the wizard.

| Starting point | Result |
|---|---|
| Empty directory | Creates a Salesforce DX project with scratch definitions and starter metadata. |
| Salesforce DX | Reads sfdx-project.json and adds nimba.yml. |
| CumulusCI | Converts cumulusci.yml and preserves the original. Review omissions with `nimba import --dry-run` before running imported flows. |
| Existing Nimba checkout | Keeps nimba.yml. You can configure clients or just check the project. |

Detection checks for Nimba first, then CumulusCI, then Salesforce DX. Use `nimba project init` for additional choices such as a managed namespace or Metadata API format.

## Choose access

**Plan** exposes run history and static plans through this MCP connection. **Owner** exposes the project’s tasks, flows, queries and actions. Before enabling owner access, review the project, plugins and Salesforce write policy. Sandbox and production writes require confirmation by default.

These options control the tools the server offers. An agent with shell access can still run commands under your OS account. To issue limited credentials for a separate client, see [agent sessions](sessions.md).

| Client | Project file |
|---|---|
| [Codex](https://developers.openai.com/codex/mcp/) | .codex/config.toml |
| [Claude Code](https://code.claude.com/docs/en/mcp) | .mcp.json |
| [Cursor](https://cursor.com/docs/context/mcp) | .cursor/mcp.json |
| [VS Code](https://code.visualstudio.com/docs/agent-customization/mcp-servers) | .vscode/mcp.json |

Review these files before sharing them with the team. If a client already has a personal registration, review it before adding another. Setup leaves personal client files alone. Optional guidance goes into AGENTS.md or CLAUDE.md. Local [feedback preferences](feedback.md) stay outside the checkout.

Automatic fixes can send Apex excerpts to the configured provider, edit files and use scratch orgs. On an existing project, review [automatic fixes](recover.md) before changing `fix` in nimba.yml.

## Link Salesforce skills

Select **Link Salesforce skills** in the wizard or use `--sf-skills`. This adds links for Apex tests, SOQL, Salesforce Flow, Lightning web components and permission sets to your agent instructions. It works independently of **Add agent guidance**. Setup runs offline and leaves skill installation to you.

```sh
nimba init --sf-skills --dry-run
nimba init --sf-skills --yes
```

Without a client list, these commands target AGENTS.md and leave MCP settings alone. Selecting Claude Code adds links to CLAUDE.md. Other selected clients share AGENTS.md.

To install skills separately, review the [Salesforce skills library and client instructions](https://github.com/forcedotcom/sf-skills#-usage). Check the scripts and permissions of each skill before using it.

Run `nimba init --remove --sf-skills --yes` to remove the links from both files while keeping other guidance, MCP settings and any skills you installed separately.

## Verify the connection

Restart the selected client in the project directory. Accept its project trust prompt only after reviewing the checkout. Ask the agent to inspect the steps of dev_org without running them. In plan mode, ask it to use `plan_flow`. In owner mode, ask it to use `search` and `describe`.

```sh
nimba doctor
nimba doctor --mcp
nimba status
```

The MCP check starts a test client against the current CLI. It verifies the server independently of your editor. No org is needed. Use `nimba doctor --org dev` to check an existing login. This does not create an org. See [run and plugin inspection](inspection.md).

## Script setup

```sh
nimba init --clients codex,claude --access plan --guidance --dry-run --json
nimba init --clients codex,claude --access plan --guidance --yes
```

The preview lists files and operations without dumping existing client settings. New registrations default to plan access. Without a client list, unattended setup leaves client settings unchanged. Run setup again to change a managed registration.

## Remove an integration

```sh
nimba init --remove --clients codex --dry-run
nimba init --remove --clients codex --yes
```

Review shared guidance before removing it. Omit the client list to remove all managed integrations and guidance. Setup preserves unrelated entries, project source, logins and feedback drafts.
