# Run logs and automatic fixes


## Share a diagnostic summary

`nimba error info` shows the last recorded command and its stack trace locally. Nimba filters known credentials, but messages and traces can still contain names, paths and business data. The next logged command replaces `~/.nimba/logs/last-run.json`. Delete that file to clear the saved log.

`nimba error gist` previews the command group, versions, timestamps and whether Nimba recorded an error. The summary omits arguments, messages and stack traces.

Anyone with the link can read a secret GitHub gist. To share the preview, use a token with gist access through `GITHUB_TOKEN` or `nimba service connect github`. Run the `nimba error gist --publish` command printed below the preview. If the summary changes, preview it again.

`nimba import --gist` uploads a separate [migration report](../README.md#move-from-cumulusci) immediately. It can include task and flow names, reasons and suggested fixes.

## Control what the model sees

For [automatic fixes](recover.md), the selected provider can receive diagnostic details such as file paths, test names and undefined identifiers. An Apex fix can include source from up to five implementation classes. Each excerpt spans the reported lines and up to eight lines on either side, with a limit of 33 lines and 4 KiB per class.

Nimba rejects classes containing recognizable credentials, email addresses, Salesforce org IDs or home directory paths. These checks can miss sensitive information. To block model requests for automatic fixes in this checkout, including requests to local providers, set [`modelData`](settings.md) to `deny`.

```sh
nimba settings set modelData deny
```
