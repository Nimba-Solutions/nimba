# Report a problem or missing tool

Check availability with `nimba feedback --help`. Feedback is off by default. Enable local drafts for this checkout with `nimba feedback mode defer`. Nothing leaves your machine when you preview or queue a report.

```sh
nimba feedback preview missing-tool --title "List dependencies" --body "Show which packages depend on each other."
nimba feedback queue missing-tool --title "List dependencies" --body "Show which packages depend on each other."
nimba feedback list
```

Use `missing-tool` for a capability you need, `workaround` for a task that took extra steps or `failure` for an unexpected result. Give the steps and expected outcome in your own words. Treat both fields as public. Shell history and MCP clients may retain what you type.

Nimba removes recognizable credentials, email addresses, your local username and the current checkout folder name. It rejects common signs of Salesforce records, queries, source code and privileged material. These checks can miss sensitive information. Leave out customer names, identifiers, logs and private details. No files or run history are attached.

## Review and send

Replace `ID` with the report ID from the queue.

```sh
nimba feedback export ID
nimba feedback send ID
```

Export prints the destination and issue JSON locally. To post to [Nimba’s issue tracker](https://github.com/Nimba-Solutions/nimba/issues), supply a GitHub token with permission to create issues in `GH_TOKEN`. If you lack access, use the export for private review.

The terminal shows the destination, title and body. Type the displayed code to send that issue or press Enter to cancel. Changes to the queue or tracker invalidate the review. Once confirmed, a draft is marked `claimed` before posting. If delivery is uncertain, check the tracker before preparing another report. Nimba never resends a claimed draft.

An owner’s MCP client can use `feedback` with `action: preview` or `action: queue` and a `report` containing `kind`, `title`, `body` and optionally `plugin`. Delegated clients have no feedback access. Only the local CLI offers delivery.

## Manage drafts and plugin trackers

Use `nimba feedback mode off` to stop collection and sending. Existing drafts stay under `~/.nimba/feedback/projects`. Use `nimba feedback discard ID` to remove one, even while feedback is off. This leaves any GitHub issue intact.

To report a plugin issue, add `--plugin @example/tool` to the preview or queue command. Set the trusted destination yourself in `~/.nimba/feedback/routes/user.json`. Keep the directory and file private to your account. On macOS and Linux use permissions `700` and `600`, respectively.

```json
{ "@example/tool": "example/tool" }
```

The mapping applies across your checkouts. Plugin reports require a configured GitHub repository. They never fall back to Nimba’s tracker.
