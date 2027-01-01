# Agent recovery for failed CI runs

This original proposal predates implementation. Its examples include experimental settings such as `profile` and raw Flowkit agent definitions that the recovery command does not accept. Use [Recover from a failed source check](recover.md) for supported commands, settings and limits.

A developer should learn which check failed, which evidence explains it and what to try next. A repair should come with a diff and an independent verification result. The original CI run stays failed. Only the required checks on a new commit can clear it.

## Adoption

Recovery defaults to off. A maintainer installs one reusable workflow caller on the default branch. The proposed setup command generates that caller for review, selects a provider and model, and configures the failure artifact on the existing checks. With a preset selected, adding the named recovery secret enables analysis. An unrelated API key never opts a repository in.

| Mode | What the maintainer permits | Result |
|---|---|---|
| `off` | No model access | Existing CI behavior |
| `analyze` | Send allowlisted failure metadata to one configured endpoint | Job summary with evidence IDs and a recommended action |
| `repair` | Also send approved source excerpts and propose edits | A patch artifact with verification status. Publication to a branch requires separate permission |

For example, a repository could use the following proposed settings in the default branch's `nimba.yml`. The endpoint and credentials live in trusted runner settings. A local endpoint needs a runner that can reach it. Loopback on a GitHub-hosted runner cannot reach a developer's laptop.

```yaml
recovery:
  mode: analyze
  profile: internal
  diagnose: ci_diagnose
  propose: ci_propose
  max_attempts: 2
```

The runner maps `internal` to an adapter, model, fixed endpoint and optional credential reference. Provide OpenAI and Anthropic presets and an OpenAI-compatible Chat Completions adapter for custom servers. Allow explicit keyless local profiles. Never guess a vendor from the key, forward a credential across redirects or fall back to a different endpoint. Reject missing credentials or unsupported required capabilities before sending context. A text-only profile can return locally validated JSON without tool calls.

Start with one profile per run. Later a trusted map from agent name to profile can route a reviewer elsewhere, subject to the same data policy. Avoid adding a provider property to every task.

The host resolves a profile once, then injects a metered `LLMProvider` into Flowkit. A credential reference identifies a runner secret. Keep the secret value inside the adapter. A repository override may narrow the host's policy, never raise its limits or introduce a new destination.

```ts
type Profile = {
  adapter: 'openai' | 'anthropic' | 'openai-compatible'
  model: string
  endpoint?: string
  credentialRef?: string
}
```

## Where the code belongs

| Owner | Existing implementation | Change |
|---|---|---|
| Flowkit | [FlowRunner](https://github.com/db-lyon/flowkit/blob/e75b98f/src/flow/runner.ts) registers agents as tasks. [AgentTask](https://github.com/db-lyon/flowkit/blob/e75b98f/src/task/agent-task.ts) handles tools and structured replies. | Add a restrictive registry mode and request accounting shared across agent calls. Keep generic iteration in Flowkit when repair ships. |
| Provider packages | [LLMProvider.complete](https://github.com/db-lyon/flowkit/blob/e75b98f/src/task/llm-provider.ts) accepts messages, tools, schemas and cancellation. Usage is optional. | Implement adapters outside the engine. Test each against a local HTTP server. Keep SDKs optional. |
| Nimba | [Project.runnerIn](../src/project.ts) supplies orgs, services and project tasks. [CI guards](../src/cli/package-hub.ts) require built-in verification flows. | Emit Salesforce diagnostics, restrict edits to eligible Apex files and verify the result in scratch orgs. Flowkit owns the recovery flows, model adapters, Git helpers, retry policy and historical evaluation. |
| Nimba Actions | [run.mjs](https://github.com/Nimba-Solutions/nimba-actions/blob/v0.1.0/src/run.mjs) consumes events, drops stderr and rejects failures before publishing outputs. | Capture evidence before throwing. Own run identity, runner isolation, artifact exchange and narrowly scoped publication. |

Use existing flow steps, references and hooks. A transport retry repeats a request. A repair attempt evaluates a different candidate. Do not use step retries or an agent calling its own flow to implement repair.

## Capture once at the failure

Preserve component names and locations in [metadata-api.ts](../src/metadata/metadata-api.ts) and failing test identities in [run-tests.ts](../src/tasks/run-tests.ts) before those functions flatten Salesforce results into messages. Carry the facts on [NimbaError](../src/errors.ts). Add a typed diagnostic alongside the existing reason in [step.end](../src/cli/run-events.ts) before [run-display.ts](../src/cli/run-display.ts) drops the code. Use the innermost failed task and deduplicate parent failures. Do not infer diagnoses by parsing rendered summaries or reading [last-run.json](../src/cli/run-log.ts), which the next command replaces.

```ts
type Evidence = {
  id: string
  code: string
  phase: 'setup' | 'execution' | 'cleanup'
  step?: string
  task?: string
  location?: { path: string, line?: number }
  component?: string
  missingSymbol?: string
  test?: string
}

type FailureV1 = {
  version: 1
  run: { repository: string, id: string, attempt: number, job: string }
  revision: { base: string, head: string, tested: string }
  flow: string
  outcome: 'failed' | 'incomplete'
  cleanup: 'passed' | 'failed' | 'unknown' | 'unneeded'
  evidence: Evidence[]
}
```

The host supplies the run envelope. Preserve the actual tested revision, including a synthetic merge commit, separately from the PR head. For local runs use a local run ID and require a clean, pinned commit before proposing changes. Each failing job writes its own document to runner temp before cleanup. Finalize cleanup status and upload even on failure when possible. Missing terminal events, malformed input or missing artifacts produce an incomplete report. A cleanup error cannot replace the primary failure.

Use strict runtime schemas, known error codes, normalized tracked paths and bounded identifiers. Allow up to 32 facts and 64 KiB per document. Reject oversized or malformed input before inference. Exclude raw messages, stacks, environment, org identifiers, test data, prompts and transcripts. Send only the minimum evidence projection to the provider. Keep repository and run IDs in the host. Never treat text from a failure, source file or model as instructions for the runner.

## Replaceable diagnosis

This prototype used Flowkit 0.25.0 with an injected `context.llm` and a host-supplied `references.recovery.prompt`. Flowkit now constructs the prompt and validates the response.

```yaml
agents:
  diagnose:
    system: Explain the failure using only cited evidence. Say when evidence is missing.
    budget: { maxIterations: 2, maxConcurrency: 1 }
    maxTokens: 800
    retries: 0
    schema:
      type: object
      required: [summary, evidence, next]
      properties:
        summary: { type: string }
        evidence: { type: array, items: { type: string } }
        next: { type: string, enum: [propose, escalate] }

flows:
  ci_diagnose:
    steps:
      1:
        task: diagnose
        options: { prompt: '${recovery.prompt}' }
```

The host reads only the final step's `result.data.parsed`. Parse it again against a strict schema, reject unknown fields and nonexistent evidence IDs, require cited facts before proposing a change, and escape output for GitHub Markdown and workflow commands. A valid citation establishes provenance, not correctness. If evidence is insufficient, say so. Never publish raw agent results, which can include tool arguments and model text even on failure.

A team can replace `ci_diagnose` with a flow that runs a deterministic classifier, a specialist and a reviewer. It must return the same final shape. `ci_propose` receives the validated diagnosis, the failing snapshot and bounded feedback from previous attempts. It returns a candidate or an explicit decision to stop. The host alone calls the verifier.

Load only the named recovery configuration from an immutable trusted revision before resolving tasks. Parse a closed subset of flows and agents. Reject unknown keys, task and agent name collisions, hooks or nested references outside the approved graph, class paths, arbitrary imports, source loaders and shell tasks. Validate references and tool arguments again at dispatch. Start with no tools. Later expose named `context.agentTools` handlers for approved file ranges and metadata facts. Arbitrary TypeScript extensions require a separately trusted installation. Do not pass a model key into the normal project runner.

## Bound the loop

Use a host-owned controller. Flowkit owns the generic state transition and the host supplies evidence, policy, persistence and verification. The first diagnosis needs no loop. Add the controller only when a second candidate can actually be evaluated.

```ts
type Candidate = {
  head: string
  edits: Array<{
    path: string
    originalBlob: string
    firstLine: number
    lastLine: number
    replacement: string
  }>
}

type Verdict =
  | { kind: 'passed', tree: string, checks: string[] }
  | { kind: 'failed', tree: string, failures: string[] }
  | { kind: 'blocked', reason: string }

type Round = {
  candidateDigest: string
  verdict: Verdict
  requests: number
  elapsedMs: number
}
```

Keep the Flowkit interface independent of GitHub, files and Salesforce. A host can persist a decision between jobs or execute the next round immediately. The following proposed function is pure. The caller supplies elapsed time and remaining allowances from trusted state.

```ts
type Decision =
  | { action: 'run', attempt: number }
  | { action: 'stop', reason: 'passed' | 'blocked' | 'limit' | 'repeated' | 'stalled' }

declare function nextRound<Result>(
  history: readonly { digest: string, result: Result }[],
  limits: { attemptsLeft: number, requestsLeft: number, msLeft: number },
  evaluate: (current: Result, prior?: Result) => 'passed' | 'blocked' | 'progress' | 'stalled',
): Decision
```

Empty history starts attempt one when all allowances are positive. A completed verification takes precedence over exhaustion of the next attempt's budget. Check a proposed digest before running the verifier as well. The trusted evaluator compares the first failure with the original baseline. For a Python project it could compare failed pytest node IDs. Nimba compares deployment component errors and Apex test identities.

1. Classify deterministic failures first. Keep known transient retries in the owning task. An ambiguous write, authentication failure, package identity conflict or missing evidence stops automatic edits.
2. Diagnose once. In repair mode allow at most three complete candidates by default. Each starts from the same immutable head and includes every intended edit. Give the next attempt the prior diff summary and normalized failed checks.
3. Accept only nonoverlapping, one-based inclusive line ranges within the exact excerpts supplied to the model. Apply them from the end of each original file. Reject stale heads, mismatched blobs, empty or repeated diffs, control files, tests, dependencies, generated artifacts, binary changes, links, path traversal and files outside the approved source roots. Start with edits to existing regular files only, at most five files and 200 changed lines. Compute the resulting tree and diff independently.
4. Run the fixed checks in a disposable workspace. Require the original failing check and the full required suite to pass on the exact candidate tree. Reject missing checks, newly skipped tests, lowered coverage requirements and unrelated regressions. A timeout or missing receipt means unverified.
5. Stop on success, a blocked verdict, cancellation, a changed head, exhausted limits, or no progress. By default a second attempt requires a strict reduction in the normalized set of failing checks without new failures. Teams can add stricter checks. The model cannot alter the verdict or reset counters.

Track the entire recovery run by repository, source run, attempt, job and revision. Deduplicate deliveries and serialize work per PR head. Persist only bounded typed state, digests and verification receipts across jobs. Reserve a request before dispatch. On uncertain completion retain the charge and never repeat an unconfirmed write. A new run starts without conversational memory. Expire recovery artifacts after seven days by default.

Default limits are six provider calls total, 800 output tokens per call for diagnosis, three repair attempts and twenty minutes elapsed including verification. Count transport retries, tool turns, schema corrections and child agents at the provider boundary. Reject oversized request bodies and cap streamed responses before parsing. Abort on cancellation or deadline. Flowkit's agent ledger charges reported usage after a response. A strict token or monetary ceiling requires conservative preauthorization and reliable accounting. Refuse that configuration if unsupported. Report unknown usage as unknown.

## GitHub execution

Use a default-branch `workflow_run` caller for completed, failed checks. The caller invokes `recover.yml` with explicit secrets. Reconstruct the run envelope from GitHub. Verify source repository, workflow identity, event, run attempt, job, actor, PR and current head before reading artifacts. Skip forks, bots, recovery runs and untrusted contributors by default. Use the [GitHub secure use guidance](https://docs.github.com/en/actions/reference/security/secure-use) for privileged workflow boundaries.

The failed job can fabricate evidence. Fetch only the artifact for the expected run, attempt and job. Cap both archive and expanded sizes. Parse one fixed JSON entry in memory and validate each reported path against the tested tree. Discard conflicting provenance. The independent verifier produces its own results and never accepts a receipt from the failing job.

| Job | Authority | Output |
|---|---|---|
| Diagnose | Read the selected artifact and trusted settings. Only this model worker receives the analysis credential. | Escaped diagnosis in the recovery job summary |
| Propose | Model access and selected read-only source data. No checkout execution or repository write permission. | Strictly validated edits |
| Check candidate | Fresh isolated worker without model credentials, org login or repository write access. Run only fixed offline checks. | Patch digest and offline results |
| Verify in Salesforce | Separate trusted verifier provisions a disposable scratch org and deploys allowlisted metadata as data. It owns the credentials and fixed commands. | Receipt bound to the exact tested tree, suite and policy |
| Publish | Fresh worker with only the required repository permissions, no model or Salesforce credential. Recheck the head and receipt. | Reviewable patch by default. Optional separate branch and PR after explicit authorization |

Start with the diagnosis job. Run repair rounds through a bounded sequence of reusable jobs with explicit inputs and outputs. The controller decides whether to schedule the next round. Do not recursively dispatch Actions runs. Keep the trusted engine and policy outside the candidate workspace. Do not execute a candidate's task files, install scripts, workflow definitions or package tooling with credentials. Require a trusted approval before executing proposed Salesforce code in a scratch org. Always attempt cleanup independently. If isolation or approval is unavailable, stop at an unverified patch. The existing validation workflow authenticates before checkout and cannot serve as the candidate sandbox unchanged.

Never automatically build a new package, promote a version, change the original PR branch or merge a repair. A later publication feature must verify the candidate against the current base and head and require normal CI on the resulting commit. Suppress recovery on its own repair branches.

## Delivery and acceptance

| Milestone | Acceptance case |
|---|---|
| Evidence | Reproduce a missing Apex field, an Apex assertion and a setup failure. Keep the first cause through scratch cleanup. Seed secrets in logs and confirm they never reach the document, model or summary. |
| Diagnosis | Run the same document locally and in Actions. A duplicate package name prompts a package identity check. Without trusted package facts the agent cannot assert an org-dependent mismatch. No new package is created. |
| Provider support | Exercise a hosted adapter and a local compatible server. Verify cancellation, missing usage, malformed JSON, redirect refusal and bounded retries. Missing credentials leave the CI result intact. |
| Repair | A deliberately broken source reference yields an isolated patch. Reject a deleted assertion, a changed workflow, a forged receipt and a stale head. Test a non-Salesforce fixture with the same controller. |
| Verification | Demonstrate failure on the original tree and success on the candidate in fresh scratch orgs. A passing offline check alone cannot authorize publication as verified. |
| Improvement | Replay a proposed preflight rule on historical failures and passing controls, then evaluate on held-out cases. Report prevented failures, false positives, regressions, elapsed time and model calls. Submit the rule for separate review. |
