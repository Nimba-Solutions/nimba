# Recover from a failed task


## Resume a local run

Configure a [model provider](#choose-a-model) in a trusted project. Automatic fixes are off by default. Add `fix: true` to `nimba.yml` or choose an option on `nimba task run` or `nimba flow run`.

```sh
nimba flow run ci_validate_source --org dev --fix
nimba task run deploy --org dev --analyze
```

| Command option | Effect for this run |
|---|---|
| No option | Use the project, flow and task settings |
| `--fix` | Diagnose failures and apply verified fixes where supported |
| `--no-fix` | Disable automatic fixes and diagnosis |
| `--analyze` | Diagnose failures without editing files |

After retries run out, the model receives the task name, implementation class and structured error details. Unexpected exceptions may supply only an error category. Nimba omits raw exception messages, stack traces and task options. Without a safe fix, the original failure stands.

**Enabling automatic fixes authorizes local edits and scratch org use.** For a failed Apex deployment to a scratch org, Nimba can send [excerpts of cited classes](#request-a-patch) to the provider and [verify a repair](#verify-in-salesforce) using your Dev Hub. Start from a clean Git clone with an Apex-only `force-app` directory. Nimba checks the revision again before applying the verified change. It leaves the edit unstaged and retries the failed deployment once. The flow continues from that step, even inside a nested flow. Review `git diff` afterward. If the retry fails, the edit stays in your checkout.

Other failures get a diagnosis only. Use `--json` to follow `recovery` events by step path.

## Choose which failures to handle

Enable fixes for one flow and exclude the test task.

```yaml
flows:
  validate:
    fix: true
    steps:
      1: { task: deploy }
      2: { task: run_tests }
tasks:
  run_tests:
    fix: false
```

Command options take precedence over task, flow and project settings, in that order. Nested settings can lower `fix_options.max_attempts`.


## Choose a model

GitHub workflows require Nimba Actions `v0.18.0` or later. The CLI defaults to OpenAI `gpt-4.1-mini`. Actions defaults to `local`, which runs `qwen3-4b` on the runner without an API key. The bundled model is available only in Actions.

This `nimba.yml` example sets a compatible API as the project default.

```yaml
fix_options:
  provider: openai-compatible
  model: your-model
  endpoint: https://models.example.org/v1
```

Choose `openai` or `anthropic` with a model name for those providers. A [local plugin](plugins.md) can register a provider such as `plugin:team`. Only `openai-compatible` accepts an endpoint. Flowkit appends `/chat/completions`. Use HTTPS for remote endpoints and keep credentials out of URLs and YAML.

Use [runtime settings](settings.md) to override the model for your checkout, limit requests or block model access. Run `nimba settings list model` to see which choice takes effect.

| Setting | CLI environment variable or Actions repository variable | Optional workflow input |
| --- | --- | --- |
| `fix_options.provider` | `NIMBA_AI_PROVIDER` | `fix-provider` |
| `fix_options.model` | `NIMBA_AI_MODEL` | `fix-model` |
| `fix_options.endpoint` | `NIMBA_AI_ENDPOINT` | None |

Workflow inputs override repository variables. Provider and model variables override project settings. When switching providers, specify the new model and any required endpoint. Actions checks that the `NIMBA_AI_ENDPOINT` repository variable matches `fix_options.endpoint` before sending a request.

For hosted providers, supply `NIMBA_AI_KEY` through your secret manager. In Actions, pass it as a secret to the feature workflow. Review the [Apex files the provider can receive](#request-a-patch) before enabling hosted fixes.

## Fix a pull request in the validation job

Set `fix: true` on the base branch to enable [automatic PR fixes](https://github.com/Nimba-Solutions/nimba-actions/blob/main/docs/validation.md#enable-automatic-fixes) for eligible changes by repository writers. The source job can replace a missing Apex identifier with a name already in the class. It retries deployment in the current scratch org and runs the remaining checks, including Apex tests.

With Nimba Actions v0.17.2 or later, the model writes a Conventional Commit subject from the verified changes by default. To set a project convention, replace `fix: true` in `nimba.yml` with the following block.

```yaml
fix:
  enabled: true
  commit:
    instructions: |
      Use Gitmoji. Start bug fixes with 🐛 and name the affected class.
      Keep the subject under 72 characters.
```

The optional `fix-commit-instructions` workflow input overrides the project instructions for that workflow. Nimba adds the validation reference separately.

After a successful retry, the job must publish the tested change to the PR branch. GitHub may require approval to validate the new commit. Bot runs cannot start another fix. Check the [PR comment and required status](https://github.com/Nimba-Solutions/nimba-actions/blob/main/docs/validation.md) after source validation and all enabled package jobs finish.

## Diagnose a pull request

[Install Nimba](../README.md#start-a-project) and set [`capture-failure: true`](https://github.com/Nimba-Solutions/nimba-actions/blob/main/docs/validation.md#save-diagnostics-instead-of-applying-fixes) in the feature workflow instead of applying inline fixes. Download the failed run’s artifact and extract `failure.json`.

## Diagnose the failure

Run `nimba recover failure.json` from a trusted directory. Use `--config nimba.yml` to load the [project model settings](#choose-a-model).

For a local server with an OpenAI-compatible API, use its model name and base URL. This PowerShell example assumes the server accepts requests without a key.

```powershell
Remove-Item Env:NIMBA_AI_KEY -ErrorAction SilentlyContinue
$env:NIMBA_AI_PROVIDER = 'openai-compatible'
$env:NIMBA_AI_MODEL = 'local-model'
$env:NIMBA_AI_ENDPOINT = 'http://127.0.0.1:8080/v1'
nimba recover ./failure.json --json
```

The model sees structured facts such as component names, paths, test names and missing symbols. Compare the diagnosis with the evidence IDs it cites. A setup failure, incomplete cleanup or unsupported error stops recovery before a model call.

## Request a patch

Check out the reported PR head in a regular Git clone. Nimba reads committed files and ignores uncommitted edits. Use a new output path.

```sh
nimba recover failure.json --source ./repo --patch fix.patch
git -C ./repo apply --check ../fix.patch
```

This command authorizes sending numbered excerpts from up to five cited Apex classes to the provider. Each excerpt covers at most 33 lines and 4 KiB. See [privacy controls](privacy.md). Review the files for sensitive data first. Nimba accepts existing implementation classes under `force-app/main/default/classes` up to 32 KiB each. It rejects edits to tests, generated code and metadata. The limit is 200 added and removed lines combined. A failing test name alone provides too little information to select an implementation file.

The checkout stays unchanged. Review any `unverified` patch and run the required checks before merging. The legacy read-only `recover.yml` workflow also stops at an unverified patch. The original check stays failed.

## Verify in Salesforce

**`--verify-scratch` authorizes generated Apex to run in new scratch orgs on your Dev Hub.** Nimba creates a fresh one-day org for the baseline and each candidate, up to four by default. It attempts deletion after each run.

```sh
nimba recover failure.json --source ./repo --patch checked.patch --verify-scratch --json
```

The verifier builds a temporary project with fixed settings from an Apex-only `force-app` tree with paired class descriptors and tests. The baseline must reproduce the reported failures. Another attempt requires fewer failures and no new ones.

Nimba writes a verified patch only if all classes deploy, all Apex tests pass without skips and org coverage reaches 75%. Other project checks still apply.

## Customize the recovery flows

Pass `--config trusted.yml` to read settings from a file you control. GitHub uses the base branch’s `nimba.yml`. This example adds a second opinion and allows one repair attempt when you explicitly request a patch.

```yaml
fix_options:
  diagnose: investigate
  max_attempts: 1
agents:
  reviewer:
    system: Escalate if the proposed fix depends on unknown org configuration.
flows:
  investigate:
    steps:
      1: { task: diagnose }
      2: { task: reviewer }
```

For diagnosis alone, omit `fix` from the config and leave out patch options. An explicit `fix: false` blocks model calls for `nimba recover`.

| Setting | Default |
| --- | --- |
| `fix_options.diagnose` | `ci_diagnose` |
| `fix_options.propose` | `ci_propose` |
| `fix_options.max_attempts` | `3` (positive integer) |

Each flow accepts up to six numbered steps. Custom agents accept only `system` instructions. The request budget is the number of diagnosis steps plus the number of proposal steps multiplied by `max_attempts`, with a minimum of six requests. Local recovery has a twenty-minute deadline. GitHub uses a shorter model timeout.

[Flowkit](https://github.com/db-lyon/flowkit/blob/main/docs/recovery.md) provides the flows, provider adapters, patch policy interface and verification loop. Its `replay` function compares proposed checks against historical and held-out cases. These APIs work independently of Salesforce.
